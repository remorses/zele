// Calendar client interface used by the `zele cal` commands, and its CalDAV implementation.
// Two implementations, picked per account by its granted scopes (getCalendarClients in auth.ts):
// - CalDavCalendarClient (this file): Google bearer tokens or password-authenticated CalDAV.
// - GoogleCalendarApiClient (google-calendar-client.ts): Calendar REST API, needs only
//   `calendar.events` + `calendar.calendarlist.readonly`. Used by zele's own client.
//
// CalDAV implementation:
// Uses tsdav for CalDAV protocol and ts-ics for typed iCalendar parse/generate.
// Auth: Google bearer tokens or Basic auth with an app-specific password.
// Google CalDAV endpoint: https://apidata.googleusercontent.com/caldav/v2/
// Cache is built into the client for stable metadata lookups (calendar list/timezone).
// Event listing is always fresh so CLI output reflects newly created/updated events.
// Calendar metadata is cached in SQLite; event objects stay live.

import {
  createAccount,
  fetchCalendars,
  calendarQuery,
  createCalendarObject,
  updateCalendarObject,
  deleteCalendarObject,
  type DAVCalendar,
  type DAVCalendarObject,
} from 'tsdav'
import {
  convertIcsCalendar,
  generateIcsCalendar,
  type IcsCalendar,
  type IcsEvent,
  type IcsAttendee,
  type IcsDateObject,
} from 'ts-ics'
import crypto from 'node:crypto'
import { z } from 'zod'
import * as errore from 'errore'
import * as orm from 'drizzle-orm'
import { getDb, schema } from './db.js'
import { AuthError, isAuthLikeError, ApiError, NotFoundError, ParseError, MissingDataError, UnsupportedError, mapConcurrent } from './api-utils.js'

/** Boundary helper: wrap a tsdav/CalDAV call, converting auth-like errors to AuthError values.
 *  Non-auth errors are wrapped in ApiError so they remain error values (no throwing).
 *  Original error is preserved as `cause` for debugging. */
function caldavBoundary<T>(email: string, fn: () => Promise<T>) {
  return errore.tryAsync({
    try: fn,
    catch: (err) => isAuthLikeError(err)
      ? new AuthError({ email, reason: String(err), cause: err })
      : new ApiError({ reason: String(err), cause: err }),
  })
}

/** Turn a non-ok HTTP response into an error value.
 *  tsdav write helpers (PUT, DELETE) return the raw Response without checking its status. */
function responseError({ email, res, what }: { email: string; res: Response; what: string }): AuthError | ApiError | undefined {
  if (res.ok) return undefined
  const reason = `${what} failed: ${res.status} ${res.statusText}`
  if (res.status === 401) return new AuthError({ email, reason })
  return new ApiError({ reason })
}

// ---------------------------------------------------------------------------
// Shared types and the CalendarClient interface
// ---------------------------------------------------------------------------

export interface CalendarListItem {
  id: string
  summary: string
  primary: boolean
  role: string
  timezone: string
  backgroundColor: string
}

export interface CalendarEvent {
  id: string
  summary: string
  start: string // RFC3339 or date
  end: string
  startDate?: string // date-only for all-day events
  endDate?: string
  allDay: boolean
  description: string
  location: string
  status: string
  htmlLink: string
  meetLink: string | null
  attendees: CalendarAttendee[]
  recurrence: string[]
  reminders: CalendarReminder[]
  colorId: string | null
  visibility: string
  transparency: string
  calendarId?: string // set when merging across calendars
  // CalDAV-specific: needed for update/delete
  url?: string
  etag?: string
  uid?: string
  recurrenceId?: string
  ics?: string // raw iCalendar object, patched in place by respondToEvent
}

export interface CalendarAttendee {
  email: string
  name: string | null
  status: string
  self: boolean
  organizer: boolean
}

export interface CalendarReminder {
  method: string
  minutes: number
}

export interface EventListResult {
  events: CalendarEvent[]
  nextPageToken: string | null
  timezone: string
}

export interface FreeBusyBlock {
  start: string
  end: string
}

export interface FreeBusyResult {
  calendar: string
  busy: FreeBusyBlock[]
}

export interface ListEventsParams {
  calendarId?: string
  timeMin?: string
  timeMax?: string
  query?: string
  maxResults?: number
  pageToken?: string
}

export interface EventRef {
  calendarId?: string
  eventId: string
}

export interface CreateEventParams {
  calendarId?: string
  summary: string
  start: string
  end: string
  allDay?: boolean
  description?: string
  location?: string
  attendees?: string[]
  withMeet?: boolean
  recurrence?: string[]
  reminders?: CalendarReminder[]
  colorId?: string
  visibility?: string
  transparency?: string
}

export interface UpdateEventParams extends EventRef {
  summary?: string
  start?: string
  end?: string
  allDay?: boolean
  description?: string
  location?: string
  addAttendees?: string[]
  removeAttendees?: string[]
  withMeet?: boolean
  colorId?: string
  visibility?: string
  transparency?: string
}

export interface RespondParams extends EventRef {
  status: 'accepted' | 'declined' | 'tentative'
  comment?: string
}

export type CalendarWriteError = AuthError | ApiError | NotFoundError | MissingDataError | ParseError | UnsupportedError

/** What the `zele cal` commands need from a calendar backend. `calendarId` defaults to 'primary'. */
export interface CalendarClient {
  listCalendars(): Promise<CalendarListItem[] | AuthError | ApiError>
  getTimezone(calendarId?: string): Promise<string | AuthError | ApiError | NotFoundError>
  listEvents(params?: ListEventsParams): Promise<EventListResult | AuthError | ApiError | NotFoundError>
  getEvent(params: EventRef): Promise<CalendarEvent | AuthError | ApiError | NotFoundError | ParseError>
  createEvent(params: CreateEventParams): Promise<CalendarEvent | CalendarWriteError>
  updateEvent(params: UpdateEventParams): Promise<CalendarEvent | CalendarWriteError>
  deleteEvent(params: EventRef): Promise<void | CalendarWriteError>
  respondToEvent(params: RespondParams): Promise<CalendarEvent | CalendarWriteError>
}

const FREEBUSY_MAX_EVENTS = 200

/** Never report a failed calendar read as free time. */
export async function getFreeBusy({ client, calendarIds, timeMin, timeMax }: {
  client: CalendarClient
  calendarIds: string[]
  timeMin: string
  timeMax: string
}) {
  return mapConcurrent(
    calendarIds, async (calendarId) => {
      const result = await client.listEvents({ calendarId, timeMin, timeMax, maxResults: FREEBUSY_MAX_EVENTS })
      if (result instanceof Error) return result
      const busy = result.events
        .filter((e) => e.transparency !== 'transparent' && !e.allDay)
        .map((e) => ({ start: e.start, end: e.end }))
      return { calendar: calendarId, busy }
    },
  )
}

// ---------------------------------------------------------------------------
// ts-ics conversion helpers
// ---------------------------------------------------------------------------

/** Convert an IcsDateObject to an RFC3339 string or YYYY-MM-DD date string */
function icsDateToString(d: IcsDateObject): string {
  if (d.type === 'DATE') {
    // All-day: return YYYY-MM-DD
    return d.date.toISOString().split('T')[0]!
  }
  return d.date.toISOString()
}

/** Map ts-ics PARTSTAT to our lowercase status */
function mapPartstat(partstat?: string): string {
  if (!partstat) return 'needsAction'
  switch (partstat) {
    case 'ACCEPTED': return 'accepted'
    case 'DECLINED': return 'declined'
    case 'TENTATIVE': return 'tentative'
    case 'NEEDS-ACTION': return 'needsAction'
    default: return partstat.toLowerCase()
  }
}

/** Create an IcsDateObject from an RFC3339 string or YYYY-MM-DD */
function toIcsDate(dateStr: string, allDay = false): IcsDateObject {
  if (allDay || /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return { date: new Date(dateStr + 'T00:00:00Z'), type: 'DATE' }
  }
  return { date: new Date(dateStr), type: 'DATE-TIME' }
}

/** Generate a new UID for calendar events */
function generateUID(): string {
  return `${crypto.randomUUID()}@zele`
}

/** Object URL for an event uid: `<calendar url><encoded uid>.ics`.
 *  Google serves its own events at this URL, and createEvent saves new events there. */
function eventObjectUrl(calendarUrl: string, uid: string): string {
  const base = calendarUrl.endsWith('/') ? calendarUrl : `${calendarUrl}/`
  return `${base}${encodeURIComponent(uid)}.ics`
}

/** CalDAV UTC time format for time-range filters: 20261114T100000Z */
function caldavTime(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`
}

/** Read a text value from a parsed DAV property (string, `{_cdata}` or `{_text}`). */
function davText(value: string | { _cdata?: string; _text?: string } | undefined): string | undefined {
  if (typeof value === 'string') return value
  return value?._cdata ?? value?._text
}

/** Find the event with this id or uid in calendar objects, skipping unparseable ones. */
function findEventInObjects(objects: DAVCalendarObject[], eventId: string): CalendarEvent | undefined {
  for (const obj of objects) {
    if (!obj.data) continue
    const events = parseICalData(obj.data, obj)
    if (events instanceof ParseError) continue
    const match = events.find((e) => e.id === eventId)
    if (match) return match
  }
  return undefined
}

const OCCURRENCE_ID_PREFIX = 'caldav-instance:'
const DAY_MS = 86_400_000
const OCCURRENCE_ID = z.tuple([
  z.string().min(1),
  z.string().refine((value) => Number.isFinite(Date.parse(value))),
])

function decodeCalDavEventId(id: string) {
  if (!id.startsWith(OCCURRENCE_ID_PREFIX)) return { uid: id, recurrenceId: null }
  const parsed = errore.try(() => OCCURRENCE_ID.parse(JSON.parse(Buffer.from(id.slice(OCCURRENCE_ID_PREFIX.length), 'base64url').toString())))
  if (parsed instanceof Error) return new ParseError({ what: 'CalDAV occurrence ID', reason: 'Use an event ID from zele cal events.', cause: parsed })
  return { uid: parsed[0], recurrenceId: parsed[1] }
}

function occurrenceWriteError(id: string) {
  if (!id.startsWith(OCCURRENCE_ID_PREFIX)) return
  return new UnsupportedError({
    feature: 'Individual recurring occurrence changes',
    accountType: 'CalDAV',
    hint: 'Edit one occurrence in your calendar app. Use series_id only when you intend to change the whole series.',
  })
}

/** Convert a single IcsEvent to our CalendarEvent type */
function icsEventToCalendarEvent(event: IcsEvent, calObj?: DAVCalendarObject): CalendarEvent {
  const recurrenceId = event.recurrenceId ? icsDateToString(event.recurrenceId.value) : undefined
  const allDay = event.start.type === 'DATE'

  const startStr = icsDateToString(event.start)
  // ts-ics events have either `end` or `duration`
  const endDate = event.end
    ? icsDateToString(event.end)
    : startStr // fallback if no end

  // Attendees
  const attendees: CalendarAttendee[] = (event.attendees ?? []).map((a) => ({
    email: a.email,
    name: a.name ?? null,
    status: mapPartstat(a.partstat),
    self: false,
    organizer: false,
  }))

  // Mark organizer in attendees
  if (event.organizer) {
    for (const a of attendees) {
      if (a.email.toLowerCase() === event.organizer!.email.toLowerCase()) {
        a.organizer = true
      }
    }
  }

  // Extract Meet link from description
  let meetLink: string | null = null
  const desc = event.description ?? ''
  const meetMatch = desc.match(/https:\/\/meet\.google\.com\/[\w-]+/)
  if (meetMatch) meetLink = meetMatch[0]

  // Recurrence rules — convert back to RRULE string if present
  const recurrence: string[] = []
  if (event.recurrenceRule) {
    // ts-ics stores parsed rule; we'd need to re-serialize — store as-is for display
    const r = event.recurrenceRule
    const parts: string[] = [`FREQ=${r.frequency}`]
    if (r.interval) parts.push(`INTERVAL=${r.interval}`)
    if (r.count) parts.push(`COUNT=${r.count}`)
    if (r.until) parts.push(`UNTIL=${icsDateToString(r.until).replace(/[-:]/g, '')}`)
    if (r.byDay) parts.push(`BYDAY=${r.byDay.map((d) => (d.occurrence ?? '') + d.day).join(',')}`)
    if (r.byMonth) parts.push(`BYMONTH=${r.byMonth.join(',')}`)
    if (r.byMonthday) parts.push(`BYMONTHDAY=${r.byMonthday.join(',')}`)
    recurrence.push(`RRULE:${parts.join(';')}`)
  }

  // Reminders from alarms
  const reminders: CalendarReminder[] = (event.alarms ?? []).map((alarm) => {
    let minutes = 0
    if (alarm.trigger.type === 'relative') {
      const d = alarm.trigger.value
      minutes = (d.weeks ?? 0) * 10080 + (d.days ?? 0) * 1440 + (d.hours ?? 0) * 60 + (d.minutes ?? 0)
    }
    return { method: alarm.action ?? 'popup', minutes }
  })

  return {
    id: recurrenceId
      ? OCCURRENCE_ID_PREFIX + Buffer.from(JSON.stringify([event.uid, recurrenceId])).toString('base64url')
      : event.uid,
    summary: event.summary || '(no title)',
    start: startStr,
    end: endDate,
    startDate: allDay ? startStr : undefined,
    endDate: allDay ? endDate : undefined,
    allDay,
    description: desc,
    location: event.location ?? '',
    status: (event.status ?? 'CONFIRMED').toLowerCase(),
    htmlLink: '',
    meetLink,
    attendees,
    recurrence,
    reminders,
    colorId: null,
    visibility: event.class === 'PRIVATE' ? 'private' : 'default',
    transparency: event.timeTransparent === 'TRANSPARENT' ? 'transparent' : 'opaque',
    url: calObj?.url,
    etag: calObj?.etag,
    uid: event.uid,
    recurrenceId,
    ics: calObj?.data,
  }
}

/** Set PARTSTAT on the ATTENDEE lines for `email`, leaving the rest of the object untouched */
function setOwnPartstat(ics: string, email: string, partstat: string): string {
  const mailto = `mailto:${email.toLowerCase()}`
  return ics
    .replace(/\r?\n[ \t]/g, '') // unfold
    .split(/\r?\n/)
    .map((line) => {
      if (!/^ATTENDEE[;:]/i.test(line)) return line
      const i = line.search(/:mailto:/i)
      if (i < 0 || line.slice(i + 1).toLowerCase() !== mailto) return line
      const params = line.slice(0, i).split(';').filter((p) => !/^(PARTSTAT|RSVP)=/i.test(p))
      return [...params, `PARTSTAT=${partstat}`].join(';') + line.slice(i)
    })
    .join('\r\n')
}

/** Keep physical folding, nested alarms, exceptions, and unknown properties when editing a series. */
function findICalEvent({ ics, uid }: { ics: string; uid: string }) {
  const lines = ics.split(/\r?\n(?![ \t])/)
  let start = -1
  let depth = 0
  let properties: string[] = []
  for (const [index, line] of lines.entries()) {
    if (line.toUpperCase() === 'BEGIN:VEVENT' && start < 0) {
      start = index
      properties = []
      depth = 0
      continue
    }
    if (start < 0) continue
    if (line.toUpperCase() === 'END:VEVENT' && depth === 0) {
      const eventUid = properties.find((value) => /^UID:/i.test(value))?.replace(/\r?\n[ \t]/g, '').slice('UID:'.length)
      if (eventUid === uid && !properties.some((value) => /^RECURRENCE-ID[;:]/i.test(value))) {
        return { lines, start, end: index, properties }
      }
      start = -1
      continue
    }
    if (/^BEGIN:/i.test(line)) depth++
    if (depth === 0) properties.push(line)
    if (/^END:/i.test(line)) depth--
  }
  return new ParseError({ what: `event ${uid}`, reason: 'No matching series in the original iCalendar data' })
}

function icalPropertyName(line: string): string {
  return line.split(/[;:]/, 1)[0]!.toUpperCase()
}

function patchICalEvent({ ics, generated, uid, fields, addAttendees, removeAttendees }: {
  ics: string
  generated: string
  uid: string
  fields: string[]
  addAttendees?: string[]
  removeAttendees?: string[]
}) {
  const original = findICalEvent({ ics, uid })
  if (original instanceof Error) return original
  const replacement = findICalEvent({ ics: generated, uid })
  if (replacement instanceof Error) return replacement
  const changed = new Set([...fields, 'DTSTAMP', 'SEQUENCE'])
  if (changed.has('DTEND')) changed.add('DURATION')
  if (addAttendees?.length && !original.properties.some((line) => /^ORGANIZER[;:]/i.test(line))) {
    changed.add('ORGANIZER')
  }
  const sequence = original.properties.find((line) => /^SEQUENCE:/i.test(line))?.slice('SEQUENCE:'.length)
  const nextSequence = Number(sequence ?? 0) + 1
  const newProperties = replacement.properties.filter((line) => changed.has(icalPropertyName(line)) && !/^SEQUENCE:/i.test(line))
  newProperties.push(`SEQUENCE:${nextSequence}`)

  if (addAttendees || removeAttendees) {
    changed.add('ATTENDEE')
    const removed = new Set(removeAttendees?.map((email) => email.toLowerCase()))
    const attendeeEmail = (line: string) => line.replace(/\r?\n[ \t]/g, '').match(/:mailto:(.*)$/i)?.[1]?.toLowerCase()
    const kept = original.properties.filter((line) => /^ATTENDEE[;:]/i.test(line) && !removed.has(attendeeEmail(line) ?? ''))
    const existing = new Set(kept.map(attendeeEmail))
    const additions = replacement.properties.filter((line) => /^ATTENDEE[;:]/i.test(line) && !existing.has(attendeeEmail(line)))
    newProperties.push(...kept, ...additions)
  }

  let depth = 0
  const content = original.lines.slice(original.start + 1, original.end).filter((line) => {
    if (/^BEGIN:/i.test(line)) depth++
    const keep = depth !== 0 || !changed.has(icalPropertyName(line))
    if (/^END:/i.test(line)) depth--
    return keep
  })
  return [
    ...original.lines.slice(0, original.start + 1),
    ...content,
    ...newProperties,
    ...original.lines.slice(original.end),
  ].join('\r\n')
}

/** Parse all events from a raw iCal data string using ts-ics.
 *  Boundary: convertIcsCalendar (ts-ics library) may throw on malformed iCal.
 *  Returns ParseError on failure so callers can decide how to handle it. */
function parseICalData(data: string, calObj?: DAVCalendarObject): ParseError | CalendarEvent[] {
  const calendar = errore.tryFn(() => convertIcsCalendar(undefined, data))
  if (calendar instanceof Error) return new ParseError({ what: 'iCal data', reason: calendar.message })
  return (calendar.events ?? []).map((ev) => icsEventToCalendarEvent(ev, calObj))
}

/** Build an iCal string from event properties using ts-ics */
function buildICalString(props: {
  uid?: string
  summary: string
  start: string
  end: string
  allDay?: boolean
  description?: string
  location?: string
  attendees?: Array<{ email: string; name?: string; partstat?: string }>
  recurrence?: string[]
  transparency?: string
  visibility?: string
  status?: string
  sequence?: number
  organizer?: { email: string; name?: string }
}): string {
  const uid = props.uid ?? generateUID()
  const now: IcsDateObject = { date: new Date(), type: 'DATE-TIME' }

  const event: IcsEvent = {
    uid,
    summary: props.summary,
    stamp: now,
    start: toIcsDate(props.start, props.allDay),
    end: toIcsDate(props.end, props.allDay),
  }

  if (props.description) event.description = props.description
  if (props.location) event.location = props.location
  if (props.status) event.status = props.status.toUpperCase() as any
  if (props.transparency) event.timeTransparent = props.transparency.toUpperCase() as any
  if (props.visibility === 'private') event.class = 'PRIVATE'
  if (props.sequence !== undefined) event.sequence = props.sequence

  if (props.organizer) {
    event.organizer = { email: props.organizer.email, name: props.organizer.name }
  }

  if (props.attendees && props.attendees.length > 0) {
    event.attendees = props.attendees.map((a): IcsAttendee => ({
      email: a.email,
      name: a.name,
      partstat: (a.partstat as any) ?? 'NEEDS-ACTION',
      rsvp: true,
    }))
  }

  const calendar: IcsCalendar = {
    version: '2.0',
    prodId: '-//zele//zele CLI//EN',
    events: [event],
  }

  return generateIcsCalendar(calendar)
}

// ---------------------------------------------------------------------------
// CalDAV timezone extraction
// ---------------------------------------------------------------------------

/** Extract IANA timezone name from CalDAV timezone data.
 *  The timezone field may contain raw VTIMEZONE iCal data like:
 *  BEGIN:VCALENDAR\n...TZID:Europe/Rome\n...END:VCALENDAR
 *  We extract the TZID value from it. */
function extractTimezone(tz?: string): string {
  if (!tz) return 'UTC'
  // If it's already an IANA timezone name (no whitespace/newlines), return as-is
  if (!tz.includes('\n') && !tz.includes('BEGIN:')) return tz
  // Extract TZID from VTIMEZONE data
  const match = tz.match(/TZID:(.+)/m)
  if (match) return match[1]!.trim()
  // Try X-WR-TIMEZONE
  const wrMatch = tz.match(/X-WR-TIMEZONE:(.+)/m)
  if (wrMatch) return wrMatch[1]!.trim()
  return 'UTC'
}

// ---------------------------------------------------------------------------
// CalendarClient
// ---------------------------------------------------------------------------

const GOOGLE_CALDAV_URL = 'https://apidata.googleusercontent.com/caldav/v2/'
export const CALDAV_TIMEOUT_MS = 60_000

export interface CalDavCredentials {
  serverUrl: string
  username: string
  password: string
}

export type CalDavConnection =
  | { type: 'google'; accessToken: string; serverUrl?: string }
  | ({ type: 'basic' } & CalDavCredentials)

const TTL = {
  CALENDAR_LIST: 30 * 60 * 1000, // 30 minutes
} as const

function isExpired(createdAt: Date, ttlMs: number): boolean {
  return createdAt.getTime() + ttlMs < Date.now()
}

export class CalDavCalendarClient implements CalendarClient {
  private readonly headers: Record<string, string>
  private email: string
  private appId: string
  private serverUrl: string
  private connectionType: CalDavConnection['type']
  private signal: AbortSignal
  private calendarCache: DAVCalendar[] | null = null
  private timezoneCache: Record<string, string> = {}

  constructor({ connection, email, appId, signal }: {
    connection: CalDavConnection
    email: string
    appId: string
    signal: AbortSignal
  }) {
    this.headers = {
      Authorization: connection.type === 'google'
        ? `Bearer ${connection.accessToken}`
        : `Basic ${Buffer.from(`${connection.username}:${connection.password}`).toString('base64')}`,
    }
    this.email = email
    this.appId = appId
    this.serverUrl = connection.serverUrl ?? GOOGLE_CALDAV_URL
    this.connectionType = connection.type
    this.signal = signal
  }

  /** Validate credentials and discover calendars without writing account state. */
  async connect(): Promise<void | AuthError | ApiError> {
    const calendars = await this.fetchDAVCalendars()
    if (calendars instanceof Error) return calendars
  }

  // =========================================================================
  // Cache helpers (private)
  // =========================================================================

  private get account() {
    return { email: this.email, appId: this.appId }
  }

  private async getCachedCalendarList(): Promise<CalendarListItem[] | undefined> {
    const row = getDb().query.calendarList.findFirst({
      where: { email: this.account.email, appId: this.account.appId },
    }).sync()
    if (!row || isExpired(row.createdAt, row.ttlMs)) return undefined
    return JSON.parse(row.rawData) as CalendarListItem[]
  }

  private async cacheCalendarListData(data: CalendarListItem[]): Promise<void> {
    const now = new Date()
    getDb()
      .insert(schema.calendarList)
      .values({
        ...this.account,
        rawData: JSON.stringify(data),
        ttlMs: TTL.CALENDAR_LIST,
        createdAt: now,
      })
      .onConflictDoUpdate({
        target: [schema.calendarList.email, schema.calendarList.appId],
        set: { rawData: JSON.stringify(data), ttlMs: TTL.CALENDAR_LIST, createdAt: now },
      })
      .run()
  }

  private async invalidateCalendarLists(): Promise<void> {
    getDb()
      .delete(schema.calendarList)
      .where(
        orm.and(
          orm.eq(schema.calendarList.email, this.account.email),
          orm.eq(schema.calendarList.appId, this.account.appId),
        ),
      )
      .run()
  }

  // =========================================================================
  // Internal: fetch DAVCalendar list (cached per instance)
  // =========================================================================

  private async fetchDAVCalendars(): Promise<DAVCalendar[] | AuthError | ApiError> {
    if (this.calendarCache) return this.calendarCache

    const account = this.connectionType === 'google'
      ? {
          serverUrl: this.serverUrl,
          rootUrl: this.serverUrl,
          accountType: 'caldav' as const,
          homeUrl: `${this.serverUrl}${this.email}/`,
        }
      : await caldavBoundary(this.email, () => createAccount({
          account: { serverUrl: this.serverUrl, accountType: 'caldav' },
          headers: this.headers,
          loadCollections: false,
          loadObjects: false,
          fetchOptions: { signal: this.signal },
        }))
    if (account instanceof Error) return account

    const calendars = await caldavBoundary(this.email, () =>
      fetchCalendars({
        account,
        headers: this.headers,
        fetchOptions: { signal: this.signal },
      }),
    )
    if (calendars instanceof Error) return calendars

    this.calendarCache = calendars.filter((calendar) => !calendar.components?.length || calendar.components.includes('VEVENT'))
    return this.calendarCache
  }

  /** Fetch event objects with their data in one calendar-query REPORT.
   *  tsdav fetchCalendarObjects lists hrefs first and then fetches them all again
   *  (multiget, or a second query with useMultiGet: false). It throws when one href
   *  404s or the calendar changes between the two requests. */
  private async queryCalendarObjects({ calendar, timeRange }: {
    calendar: DAVCalendar
    timeRange?: { start: string; end: string }
  }): Promise<DAVCalendarObject[] | AuthError | ApiError> {
    const responses = await caldavBoundary(this.email, () =>
      calendarQuery({
        url: calendar.url,
        props: {
          'd:getetag': {},
          'c:calendar-data': timeRange
            ? { 'c:expand': { _attributes: { start: caldavTime(timeRange.start), end: caldavTime(timeRange.end) } } }
            : {},
        },
        filters: {
          'comp-filter': {
            _attributes: { name: 'VCALENDAR' },
            'comp-filter': {
              _attributes: { name: 'VEVENT' },
              ...(timeRange && {
                'time-range': { _attributes: { start: caldavTime(timeRange.start), end: caldavTime(timeRange.end) } },
              }),
            },
          },
        },
        depth: '1',
        headers: this.headers,
        fetchOptions: { signal: this.signal },
      }),
    )
    if (responses instanceof Error) return responses

    return responses.flatMap((res) => {
      const data = davText(res.props?.calendarData)
      if (!res.href || !data) return []
      return [{ url: new URL(res.href, calendar.url).href, etag: davText(res.props?.getetag), data }]
    })
  }

  /** GET one calendar object by URL. Returns undefined when nothing is stored there. */
  private async fetchCalendarObject(url: string): Promise<DAVCalendarObject | undefined | AuthError | ApiError> {
    const res = await caldavBoundary(this.email, () => fetch(url, { headers: this.headers, signal: this.signal }))
    if (res instanceof Error) return res
    if (res.status === 404) return undefined
    const statusError = responseError({ email: this.email, res, what: `GET ${url}` })
    if (statusError) return statusError

    const data = await caldavBoundary(this.email, () => res.text())
    if (data instanceof Error) return data
    return { url, etag: res.headers.get('etag') ?? undefined, data }
  }

  private calendarId(calendar: DAVCalendar): string {
    if (this.connectionType === 'basic') return calendar.url
    const parts = new URL(calendar.url).pathname.replace(/\/$/, '').split('/')
    const eventsIndex = parts.lastIndexOf('events')
    return decodeURIComponent(parts[eventsIndex > 0 ? eventsIndex - 1 : parts.length - 1]!)
  }

  /** CalDAV has no universal primary calendar. Never pick an arbitrary calendar for writes. */
  private async resolveCalendar(calendarId: string): Promise<DAVCalendar | AuthError | ApiError | NotFoundError> {
    const calendars = await this.fetchDAVCalendars()
    if (calendars instanceof Error) return calendars

    const targetId = calendarId === 'primary' && this.connectionType === 'google' ? this.email : calendarId
    const match = calendarId === 'primary' && this.connectionType === 'basic'
      ? calendars.length === 1 ? calendars[0] : undefined
      : calendars.find((calendar) => this.connectionType === 'google'
          ? this.calendarId(calendar).toLowerCase() === targetId.toLowerCase()
          : this.calendarId(calendar) === targetId)

    if (!match) {
      return new NotFoundError({ resource: `calendar "${calendarId}". Use --calendar with an id from zele cal list. Available: ${calendars.map((c) => this.calendarId(c)).join(', ')}` })
    }

    return match
  }

  // =========================================================================
  // Calendar list
  // =========================================================================

  async listCalendars(): Promise<CalendarListItem[] | AuthError | ApiError> {
    // Check cache
    const cached = await this.getCachedCalendarList()
    if (cached) return cached

    const calendars = await this.fetchDAVCalendars()
    if (calendars instanceof Error) return calendars

    const result = calendars.map((cal) => {
      const id = this.calendarId(cal)
      const isPrimary = this.connectionType === 'google'
        ? id.toLowerCase() === this.email.toLowerCase()
        : calendars.length === 1

      return {
        id,
        summary: typeof cal.displayName === 'string'
          ? cal.displayName
          : typeof cal.displayName?._text === 'string' ? cal.displayName._text : id,
        primary: isPrimary,
        role: this.connectionType === 'google' ? 'owner' : 'unknown',
        timezone: extractTimezone(cal.timezone),
        backgroundColor: cal.calendarColor ?? '',
      }
    })

    // Write cache
    await this.cacheCalendarListData(result)

    return result
  }

  // =========================================================================
  // Timezone
  // =========================================================================

  async getTimezone(calendarId = 'primary'): Promise<string | AuthError | ApiError | NotFoundError> {
    if (this.timezoneCache[calendarId]) return this.timezoneCache[calendarId]!

    const cal = await this.resolveCalendar(calendarId)
    if (cal instanceof Error) return cal

    // extractTimezone is a pure function (regex on string) — no try/catch needed.
    // Fallback to calendar list metadata if the DAVCalendar has no timezone data.
    let tz = extractTimezone(cal.timezone)
    if (tz === 'UTC' && cal.timezone) {
      // extractTimezone returned UTC as default — check calendar list for a better match
      const calendars = await this.listCalendars()
      if (calendars instanceof Error) return calendars
      const match = calendars.find((c) => c.id === this.calendarId(cal))
      if (match?.timezone && match.timezone !== 'UTC') tz = match.timezone
    }
    this.timezoneCache[calendarId] = tz
    return tz
  }

  // =========================================================================
  // Events
  // =========================================================================

  async listEvents({
    calendarId = 'primary',
    timeMin,
    timeMax,
    query,
    maxResults = 20,
  }: ListEventsParams = {}): Promise<EventListResult | AuthError | ApiError | NotFoundError> {
    // Always fresh: event lists are user-facing live data.

    const cal = await this.resolveCalendar(calendarId)
    if (cal instanceof Error) return cal
    const tz = await this.getTimezone(calendarId)
    if (tz instanceof Error) return tz

    const calObjects = await this.queryCalendarObjects({
      calendar: cal,
      timeRange: timeMin && timeMax ? { start: timeMin, end: timeMax } : undefined,
    })
    if (calObjects instanceof Error) return calObjects

    let events: CalendarEvent[] = []
    for (const obj of calObjects) {
      if (!obj.data) continue
      const parsed = parseICalData(obj.data, obj)
      if (parsed instanceof ParseError) continue // skip unparseable calendar objects
      events.push(...parsed)
    }

    if (query) {
      const q = query.toLowerCase()
      events = events.filter((e) =>
        e.summary.toLowerCase().includes(q) ||
        e.description.toLowerCase().includes(q) ||
        e.location.toLowerCase().includes(q),
      )
    }

    events.sort((a, b) => new Date(a.start).getTime() - new Date(b.start).getTime())

    const result: EventListResult = {
      events: events.slice(0, maxResults),
      nextPageToken: null,
      timezone: tz,
    }

    return result
  }

  async getEvent({ calendarId = 'primary', eventId }: EventRef): Promise<CalendarEvent | AuthError | ApiError | NotFoundError | ParseError> {
    const reference = decodeCalDavEventId(eventId)
    if (reference instanceof Error) return reference
    const cal = await this.resolveCalendar(calendarId)
    if (cal instanceof Error) return cal

    if (reference.recurrenceId) {
      const series = await this.getEvent({ calendarId, eventId: reference.uid })
      if (series instanceof Error) return series
      if (series.ics && series.url) {
        const exception = findEventInObjects([{ data: series.ics, url: series.url, etag: series.etag }], eventId)
        if (exception) return exception
      }
      const start = Date.parse(reference.recurrenceId)
      const objects = await this.queryCalendarObjects({
        calendar: cal,
        timeRange: { start: new Date(start).toISOString(), end: new Date(start + DAY_MS).toISOString() },
      })
      if (objects instanceof Error) return objects
      return findEventInObjects(objects, eventId) ?? new NotFoundError({ resource: `occurrence "${eventId}"` })
    }

    // Fast path: Google and zele store events at <encoded uid>.ics
    const direct = await this.fetchCalendarObject(eventObjectUrl(cal.url, eventId))
    if (direct instanceof Error) return direct
    const directMatch = direct && findEventInObjects([direct], eventId)
    if (directMatch) return directMatch

    // Other clients can use any filename, so scan the whole calendar
    const calObjects = await this.queryCalendarObjects({ calendar: cal })
    if (calObjects instanceof Error) return calObjects
    const match = findEventInObjects(calObjects, eventId)
    if (match) return match

    return new NotFoundError({ resource: `event "${eventId}"` })
  }

  async createEvent({
    calendarId = 'primary',
    summary,
    start,
    end,
    allDay = false,
    description,
    location,
    attendees,
    withMeet = false,
    recurrence,
    reminders,
    colorId,
    visibility,
    transparency,
  }: CreateEventParams): Promise<CalendarEvent | CalendarWriteError> {
    if (withMeet) return new UnsupportedError({
      feature: 'Google Meet creation',
      accountType: 'CalDAV',
      hint: 'Omit --meet or use a Google Calendar API account.',
    })
    const unsupported = recurrence?.length ? '--recurrence' : reminders?.length ? '--reminder' : colorId !== undefined ? '--color' : null
    if (unsupported) return new UnsupportedError({
      feature: unsupported,
      accountType: 'CalDAV',
      hint: `Omit ${unsupported} or use a Google Calendar API account.`,
    })
    const cal = await this.resolveCalendar(calendarId)
    if (cal instanceof Error) return cal
    const uid = generateUID()

    const iCalString = buildICalString({
      uid,
      summary,
      start,
      end,
      allDay,
      description,
      location,
      attendees: attendees?.map((email) => ({ email })),
      transparency,
      visibility,
      organizer: { email: this.email },
    })

    const url = eventObjectUrl(cal.url, uid)

    const createResult = await caldavBoundary(this.email, () =>
      createCalendarObject({
        calendar: cal,
        filename: `${encodeURIComponent(uid)}.ics`,
        iCalString,
        headers: this.headers,
        fetchOptions: { signal: this.signal },
      }),
    )
    if (createResult instanceof Error) return createResult
    const createError = responseError({ email: this.email, res: createResult, what: `PUT ${url}` })
    if (createError) return createError

    const events = parseICalData(iCalString)
    if (events instanceof ParseError) return events
    const event = events[0]
    if (!event) return new ParseError({ what: 'created event', reason: 'iCal round-trip produced no events' })
    event.url = url

    return event
  }

  async updateEvent({
    calendarId = 'primary',
    eventId,
    summary,
    start,
    end,
    allDay,
    description,
    location,
    addAttendees,
    removeAttendees,
    withMeet,
    colorId,
    visibility,
    transparency,
  }: UpdateEventParams): Promise<CalendarEvent | CalendarWriteError> {
    const occurrenceError = occurrenceWriteError(eventId)
    if (occurrenceError) return occurrenceError
    if (withMeet) return new UnsupportedError({
      feature: 'Google Meet creation',
      accountType: 'CalDAV',
      hint: 'Omit --meet or use a Google Calendar API account.',
    })
    if (colorId !== undefined) return new UnsupportedError({
      feature: '--color',
      accountType: 'CalDAV',
      hint: 'Omit --color or use a Google Calendar API account.',
    })
    const existing = await this.getEvent({ calendarId, eventId })
    if (existing instanceof Error) return existing
    if (!existing.url || !existing.etag || !existing.ics) {
      return new MissingDataError({ what: 'CalDAV URL, etag, or original iCalendar data', resource: `event ${eventId}` })
    }
    if ((start !== undefined || end !== undefined || allDay !== undefined) &&
      /^(RRULE|RDATE|EXDATE|RECURRENCE-ID)[;:]/im.test(existing.ics)) {
      return new UnsupportedError({
        feature: 'Moving or resizing a recurring series',
        accountType: 'CalDAV',
        hint: 'Change recurring dates and times in your calendar app so exceptions stay aligned.',
      })
    }

    // Handle attendee add/remove
    let mergedAttendees = existing.attendees.map((a) => ({
      email: a.email,
      name: a.name ?? undefined,
      partstat: a.status === 'needsAction' ? 'NEEDS-ACTION' : a.status.toUpperCase(),
    }))
    if (removeAttendees) {
      const removeSet = new Set(removeAttendees.map((e) => e.toLowerCase()))
      mergedAttendees = mergedAttendees.filter((a) => !removeSet.has(a.email.toLowerCase()))
    }
    if (addAttendees) {
      const existingSet = new Set(mergedAttendees.map((a) => a.email.toLowerCase()))
      for (const email of addAttendees) {
        if (!existingSet.has(email.toLowerCase())) {
          mergedAttendees.push({ email, name: undefined, partstat: 'NEEDS-ACTION' })
        }
      }
    }

    const generated = buildICalString({
      uid: existing.uid ?? eventId,
      summary: summary ?? existing.summary,
      start: start ?? existing.start,
      end: end ?? existing.end,
      allDay: allDay ?? existing.allDay,
      description: description !== undefined ? description : existing.description || undefined,
      location: location !== undefined ? location : existing.location || undefined,
      attendees: mergedAttendees.length > 0 ? mergedAttendees : undefined,
      transparency: transparency ?? existing.transparency,
      visibility: visibility ?? existing.visibility,
      organizer: { email: this.email },
    })
    const fields = [
      ...(summary !== undefined ? ['SUMMARY'] : []),
      ...(start !== undefined || allDay !== undefined ? ['DTSTART'] : []),
      ...(end !== undefined || allDay !== undefined ? ['DTEND'] : []),
      ...(description !== undefined ? ['DESCRIPTION'] : []),
      ...(location !== undefined ? ['LOCATION'] : []),
      ...(visibility !== undefined ? ['CLASS'] : []),
      ...(transparency !== undefined ? ['TRANSP'] : []),
    ]
    const iCalString = patchICalEvent({
      ics: existing.ics,
      generated,
      uid: existing.uid ?? eventId,
      fields,
      addAttendees,
      removeAttendees,
    })
    if (iCalString instanceof Error) return iCalString

    const updateResult = await caldavBoundary(this.email, () =>
      updateCalendarObject({
        calendarObject: { url: existing.url!, data: iCalString, etag: existing.etag },
        headers: this.headers,
        fetchOptions: { signal: this.signal },
      }),
    )
    if (updateResult instanceof Error) return updateResult
    const updateError = responseError({ email: this.email, res: updateResult, what: `PUT ${existing.url}` })
    if (updateError) return updateError

    const events = parseICalData(iCalString)
    if (events instanceof ParseError) return events
    const event = events[0]
    if (!event) return new ParseError({ what: 'updated event', reason: 'iCal round-trip produced no events' })
    event.url = existing.url
    event.etag = updateResult.headers.get('etag') ?? undefined

    return event
  }

  async deleteEvent({ calendarId = 'primary', eventId }: EventRef): Promise<void | CalendarWriteError> {
    const occurrenceError = occurrenceWriteError(eventId)
    if (occurrenceError) return occurrenceError
    const existing = await this.getEvent({ calendarId, eventId })
    if (existing instanceof Error) return existing
    if (!existing.url) {
      return new MissingDataError({ what: 'CalDAV URL', resource: `event ${eventId}` })
    }

    const deleteResult = await caldavBoundary(this.email, () =>
      deleteCalendarObject({
        calendarObject: { url: existing.url!, etag: existing.etag },
        headers: this.headers,
        fetchOptions: { signal: this.signal },
      }),
    )
    if (deleteResult instanceof Error) return deleteResult
    const deleteError = responseError({ email: this.email, res: deleteResult, what: `DELETE ${existing.url}` })
    if (deleteError) return deleteError
  }

  async respondToEvent({
    calendarId = 'primary',
    eventId,
    status,
    comment,
  }: RespondParams): Promise<CalendarEvent | CalendarWriteError> {
    const occurrenceError = occurrenceWriteError(eventId)
    if (occurrenceError) return occurrenceError
    const existing = await this.getEvent({ calendarId, eventId })
    if (existing instanceof Error) return existing
    if (!existing.url || !existing.etag) {
      return new MissingDataError({ what: 'CalDAV URL or etag', resource: `event ${eventId}` })
    }

    // Patch only our PARTSTAT in the stored object: rebuilding it would drop the organizer,
    // and Google ignores attendee replies that change the organizer
    const isAttendee = existing.attendees.some((a) => a.email.toLowerCase() === this.email.toLowerCase())
    if (!existing.ics || !isAttendee) {
      return new MissingDataError({ what: 'invitation for this account', resource: `event ${eventId}` })
    }
    const iCalString = setOwnPartstat(existing.ics, this.email, status.toUpperCase())

    const respondResult = await caldavBoundary(this.email, () =>
      updateCalendarObject({
        calendarObject: { url: existing.url!, data: iCalString, etag: existing.etag },
        headers: this.headers,
        fetchOptions: { signal: this.signal },
      }),
    )
    if (respondResult instanceof Error) return respondResult
    const respondError = responseError({ email: this.email, res: respondResult, what: `PUT ${existing.url}` })
    if (respondError) return respondError

    const events = parseICalData(iCalString)
    if (events instanceof ParseError) return events
    const event = events[0]
    if (!event) return new ParseError({ what: 'response event', reason: 'iCal round-trip produced no events' })
    event.url = existing.url

    return event
  }
}

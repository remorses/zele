// Local CalDAV protocol fixture. The parent test supplies a fresh HOME for SQLite.
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import net from 'node:net'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import * as orm from 'drizzle-orm'
import type { AddressInfo } from 'node:net'
import { CalDavCalendarClient, getFreeBusy } from '../calendar-client.ts'
import { accountSelector, getCalendarClient, getCalendarClients, getClient, loginImap } from '../auth.ts'
import { AuthError, NotFoundError, ParseError, UnsupportedError } from '../api-utils.ts'
import { closeDb, getDb, schema } from '../db.ts'

assert.ok(process.env.ZELE_TEST_HOME, 'Run through calendar-client.test.ts with an isolated HOME')
assert.equal(os.homedir(), process.env.ZELE_TEST_HOME)

const EMAIL = 'calendar@icloud.example'
const PASSWORD = 'test-app-password'
const PRINCIPAL = '/123456/principal/'
const HOME = '/123456/calendars/'
const CALENDAR = `${HOME}opaque-calendar-id/`
const EXPECTED_AUTH = `Basic ${Buffer.from(`${EMAIL}:${PASSWORD}`).toString('base64')}`
const requests: string[] = []
const objects = new Map<string, { data: string; etag: string }>()
const signal = AbortSignal.timeout(8_000)
let version = 0
let multipleCalendars = false
let expandedCalendarData: string | null = null

function multistatus(href: string, props: string) {
  return '<?xml version="1.0" encoding="utf-8"?>' +
    '<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' +
    `<D:response><D:href>${href}</D:href><D:propstat><D:status>HTTP/1.1 200 OK</D:status>` +
    `<D:prop>${props}</D:prop></D:propstat></D:response></D:multistatus>`
}

const server = http.createServer(async (req, res) => {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  const body = Buffer.concat(chunks).toString()
  const url = req.url!
  requests.push(`${req.method} ${url}`)
  if (req.headers.authorization !== EXPECTED_AUTH) {
    res.writeHead(401).end()
    return
  }
  if (req.method === 'PROPFIND') {
    let xml = ''
    if (body.includes('current-user-principal')) {
      xml = multistatus(url, `<D:current-user-principal><D:href>${PRINCIPAL}</D:href></D:current-user-principal>`)
    } else if (body.includes('calendar-home-set')) {
      assert.equal(url, PRINCIPAL)
      xml = multistatus(PRINCIPAL, `<C:calendar-home-set><D:href>${HOME}</D:href></C:calendar-home-set>`)
    } else if (url === HOME) {
      xml = multistatus(CALENDAR,
        '<D:resourcetype><D:collection/><C:calendar/></D:resourcetype>' +
        '<D:displayname>Personal</D:displayname>' +
        '<C:calendar-timezone>Europe/Rome</C:calendar-timezone>' +
        '<C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>',
      )
      xml = xml.replace('</D:multistatus>',
        `<D:response><D:href>${HOME}reminders/</D:href><D:propstat><D:status>HTTP/1.1 200 OK</D:status>` +
        '<D:prop><D:resourcetype><D:collection/><C:calendar/></D:resourcetype>' +
        '<C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set>' +
        '</D:prop></D:propstat></D:response></D:multistatus>',
      )
      if (multipleCalendars) {
        xml = xml.replace('</D:multistatus>',
          `<D:response><D:href>${HOME}second-calendar/</D:href><D:propstat><D:status>HTTP/1.1 200 OK</D:status>` +
          '<D:prop><D:resourcetype><D:collection/><C:calendar/></D:resourcetype>' +
          '<C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>' +
          '</D:prop></D:propstat></D:response></D:multistatus>',
        )
      }
    } else {
      res.writeHead(404).end()
      return
    }
    res.writeHead(207, { 'content-type': 'application/xml' }).end(xml)
    return
  }
  if (req.method === 'REPORT') {
    assert.ok(url === CALENDAR || url === `${HOME}second-calendar/`)
    const responses = [...objects].filter(([href]) => href.startsWith(url)).map(([href, object]) =>
      `<D:response><D:href>${href}</D:href><D:propstat><D:status>HTTP/1.1 200 OK</D:status><D:prop>` +
      `<D:getetag>${object.etag}</D:getetag><C:calendar-data><![CDATA[${body.includes('expand') && expandedCalendarData ? expandedCalendarData : object.data}]]></C:calendar-data>` +
      '</D:prop></D:propstat></D:response>',
    )
    const xml = `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">${responses.join('')}</D:multistatus>`
    res.writeHead(207, { 'content-type': 'application/xml' }).end(xml)
    return
  }
  if (req.method === 'GET') {
    const object = objects.get(url)
    if (!object) {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { etag: object.etag }).end(object.data)
    return
  }
  if (req.method === 'PUT' || req.method === 'DELETE') {
    assert.ok(url.startsWith(CALENDAR))
    const object = objects.get(url)
    if (req.headers['if-match'] && object?.etag !== req.headers['if-match']) {
      res.writeHead(412).end()
      return
    }
    if (req.method === 'DELETE') {
      objects.delete(url)
      res.writeHead(204).end()
      return
    }
    const etag = `"v${++version}"`
    objects.set(url, { data: body, etag })
    res.writeHead(object ? 204 : 201, { etag }).end()
    return
  }
  if (req.method === 'OPTIONS' || req.method === 'GET') {
    res.writeHead(200, { DAV: '1, 2, calendar-access' }).end()
    return
  }
  res.writeHead(405).end()
})

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
await using cleanup = new AsyncDisposableStack()
cleanup.defer(() => server.close())
cleanup.defer(() => closeDb())
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
const credentials = { serverUrl: `${origin}/`, username: EMAIL, password: PASSWORD }

console.log('Discovering principal and calendar home without guessing account paths')
const client = new CalDavCalendarClient({
  email: EMAIL,
  appId: 'imap_smtp',
  connection: { type: 'basic', ...credentials },
  signal,
})
const connected = await client.connect()
assert.ok(!(connected instanceof Error), String(connected))
assert.ok(requests.includes(`PROPFIND ${PRINCIPAL}`))
assert.ok(requests.includes(`PROPFIND ${HOME}`))

console.log('Saving a password calendar account and selecting it by capability')
const now = new Date()
getDb().insert(schema.account).values({
  email: EMAIL,
  appId: 'imap_smtp',
  accountType: 'imap_smtp',
  capabilities: 'imap,smtp,calendar',
  accountStatus: 'active',
  tokens: JSON.stringify({ caldav: credentials }),
  createdAt: now,
  updatedAt: now,
}).run()
const accounts = await getCalendarClients([EMAIL])
assert.ok(!(accounts instanceof Error))
assert.equal(accounts.length, 1)
const selected = await getCalendarClient([EMAIL])
assert.ok(!(selected instanceof Error))
const calendars = await selected.client.listCalendars()
assert.ok(!(calendars instanceof Error))
assert.equal(calendars.length, 1)
assert.equal(calendars[0]?.id, `${origin}${CALENDAR}`)
assert.equal(calendars[0]?.primary, true)
assert.equal(await selected.client.getTimezone(), 'Europe/Rome')

console.log('Creating, querying, updating, and deleting an event with opaque calendar URLs')
const created = await selected.client.createEvent({
  summary: 'Test event',
  start: '2026-11-20T09:00:00Z',
  end: '2026-11-20T09:30:00Z',
})
assert.ok(!(created instanceof Error), String(created))
const listed = await selected.client.listEvents({ calendarId: calendars[0]!.id })
assert.ok(!(listed instanceof Error))
assert.equal(listed.events[0]?.summary, 'Test event')
const cli = await promisify(execFile)('bun', ['src/cli.ts', 'cal', 'events', '--account', EMAIL, '--all', '--from', '2026-11-01', '--to', '2026-12-01'], { signal })
assert.ok(cli.stdout.includes('Test event'))
const objectPath = new URL(created.url!).pathname
console.log('Adding attendees creates an organizer and end-time edits remove DURATION')
const personal = objects.get(objectPath)!
personal.data = personal.data.replace(/^ORGANIZER[^\r\n]*\r?\n/m, '')
const invited = await selected.client.updateEvent({ eventId: created.id, addAttendees: ['guest@example.com'] })
assert.ok(!(invited instanceof Error))
assert.match(objects.get(objectPath)!.data, new RegExp(`^ORGANIZER[^\\r\\n]*:mailto:${EMAIL}$`, 'im'))
objects.get(objectPath)!.data = objects.get(objectPath)!.data.replace(/^DTEND[^\r\n]*/m, 'DURATION:PT30M')
const endChanged = await selected.client.updateEvent({ eventId: created.id, end: '2026-11-20T10:00:00Z' })
assert.ok(!(endChanged instanceof Error))
assert.ok(!objects.get(objectPath)!.data.includes('DURATION:'))
assert.equal(endChanged.end, '2026-11-20T10:00:00.000Z')
assert.match(objects.get(objectPath)!.data, /^DTEND[;:]/m)
const stored = objects.get(objectPath)!
stored.data = stored.data.replace('END:VEVENT',
  'RRULE:FREQ=DAILY;COUNT=5\r\n' +
  'X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC\r\n' +
  'BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:Reminder\r\nEND:VALARM\r\nEND:VEVENT',
)
const exception = [
  'BEGIN:VEVENT',
  `UID:${created.id}`,
  'RECURRENCE-ID:20261121T090000Z',
  'DTSTART:20261121T100000Z',
  'DTSTAMP:20261101T000000Z',
  'SUMMARY:Exception event',
  'END:VEVENT',
].join('\r\n')
stored.data = stored.data.replace('END:VCALENDAR', `${exception}\r\nEND:VCALENDAR`)
const originalOrganizer = stored.data.match(/^ORGANIZER.*$/m)?.[0]
const updated = await selected.client.updateEvent({ eventId: created.id, summary: 'Updated event' })
assert.ok(!(updated instanceof Error), String(updated))
const read = await selected.client.getEvent({ eventId: created.id })
assert.ok(!(read instanceof Error))
assert.equal(read.summary, 'Updated event')
assert.equal(read.recurrence[0], 'RRULE:FREQ=DAILY;COUNT=5')
assert.equal(read.reminders.length, 1)
assert.ok(read.ics?.includes('X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC'))
assert.ok(read.ics?.includes(exception))
assert.equal(read.ics?.match(/^ORGANIZER.*$/m)?.[0], originalOrganizer)
const beforeUnsafeEdit = objects.get(objectPath)!.data
assert.ok(await selected.client.updateEvent({ eventId: created.id, start: '2026-11-20T11:00:00Z' }) instanceof UnsupportedError)
expandedCalendarData = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', `UID:${created.id}`,
  'RECURRENCE-ID:20261120T090000Z', 'DTSTART:20261120T090000Z', 'DTEND:20261120T100000Z',
  'DTSTAMP:20261101T000000Z', 'SUMMARY:Expanded occurrence', 'END:VEVENT',
  exception, 'END:VCALENDAR',
].join('\r\n')
const expanded = await selected.client.listEvents({ timeMin: '2026-11-20T00:00:00Z', timeMax: '2026-11-22T00:00:00Z' })
assert.ok(!(expanded instanceof Error))
assert.equal(new Set(expanded.events.map((event) => event.id)).size, 2)
const generatedOccurrence = expanded.events.find((event) => event.summary === 'Expanded occurrence')!
assert.notEqual(generatedOccurrence.id, created.id)
const generatedRead = await selected.client.getEvent({ eventId: generatedOccurrence.id })
assert.ok(!(generatedRead instanceof Error))
assert.equal(generatedRead.summary, 'Expanded occurrence')
assert.ok(await selected.client.getEvent({ eventId: 'caldav-instance:invalid' }) instanceof ParseError)
assert.ok(await selected.client.deleteEvent({ eventId: generatedOccurrence.id }) instanceof UnsupportedError)
expandedCalendarData = null
const occurrences = await selected.client.listEvents()
assert.ok(!(occurrences instanceof Error))
const occurrence = occurrences.events.find((event) => event.summary === 'Exception event')!
assert.ok(occurrence)
assert.notEqual(occurrence.id, created.id)
const occurrenceRead = await selected.client.getEvent({ eventId: occurrence.id })
assert.ok(!(occurrenceRead instanceof Error))
assert.equal(occurrenceRead.start, '2026-11-21T10:00:00.000Z')
assert.ok(await selected.client.updateEvent({ eventId: occurrence.id, summary: 'Do not change the series' }) instanceof UnsupportedError)
assert.ok(await selected.client.deleteEvent({ eventId: occurrence.id }) instanceof UnsupportedError)
assert.equal(objects.get(objectPath)!.data, beforeUnsafeEdit)
assert.equal(await selected.client.deleteEvent({ eventId: created.id }), undefined)
assert.equal(objects.size, 0)

console.log('Requiring an explicit calendar when more than one is discovered')
multipleCalendars = true
const ambiguous = new CalDavCalendarClient({
  email: EMAIL,
  appId: 'imap_smtp',
  connection: { type: 'basic', ...credentials },
  signal,
})
assert.ok(await ambiguous.getTimezone() instanceof NotFoundError)
assert.equal(await ambiguous.getTimezone(`${origin}${CALENDAR}`), 'Europe/Rome')
getDb().delete(schema.calendarList).where(orm.eq(schema.calendarList.email, EMAIL)).run()
const allCalendars = await promisify(execFile)('bun', ['src/cli.ts', 'cal', 'events', '--account', EMAIL, '--all', '--from', '2026-11-01', '--to', '2026-12-01'], { signal })
assert.ok(!allCalendars.stderr.includes('Failed to fetch'), allCalendars.stderr)
assert.ok(requests.includes(`REPORT ${HOME}second-calendar/`))
const freebusy = await promisify(execFile)('bun', ['src/cli.ts', 'cal', 'freebusy', `${origin}${CALENDAR}`, '--account', EMAIL, '--from', '2026-11-01', '--to', '2026-12-01'], { signal })
assert.ok(freebusy.stdout.includes('(free)'))
multipleCalendars = false

console.log('Rejecting unsupported Meet requests and revoked passwords')
const unsupported = await selected.client.createEvent({
  summary: 'No Meet',
  start: '2026-11-20T09:00:00Z',
  end: '2026-11-20T09:30:00Z',
  withMeet: true,
})
assert.ok(unsupported instanceof UnsupportedError)
assert.equal(objects.size, 0)
const revoked = new CalDavCalendarClient({
  email: EMAIL,
  appId: 'imap_smtp',
  connection: { type: 'basic', ...credentials, password: 'revoked' },
  signal,
})
assert.ok(await revoked.connect() instanceof AuthError)
const unavailable = await getFreeBusy({ client: revoked, calendarIds: [`${origin}${CALENDAR}`], timeMin: '2026-11-01T00:00:00Z', timeMax: '2026-12-01T00:00:00Z' })
assert.ok(unavailable instanceof AuthError)
const rejected = await loginImap({
  email: 'new@example.com',
  imapHost: 'must-not-be-contacted.invalid',
  password: PASSWORD,
  caldav: { ...credentials, password: 'revoked' },
  signal,
})
assert.ok(rejected instanceof AuthError)
assert.equal(getDb().query.account.findMany().sync().length, 1)

console.log('Selecting one account when two providers share an email address')
const secondAppId = 'another-provider'
getDb().insert(schema.account).values({
  email: EMAIL, appId: secondAppId, accountType: 'imap_smtp',
  capabilities: 'imap,calendar', accountStatus: 'active',
  tokens: JSON.stringify({ caldav: credentials }), createdAt: now, updatedAt: now,
}).run()
const selector = accountSelector({ email: EMAIL, appId: 'imap_smtp' })
const exact = await getCalendarClient([selector])
assert.ok(!(exact instanceof Error))
assert.equal(exact.appId, 'imap_smtp')
assert.equal((await getClient([selector])).appId, 'imap_smtp')
const duplicate = await getCalendarClient([EMAIL])
assert.ok(duplicate instanceof Error)
assert.ok(duplicate.message.includes(selector))
assert.ok(duplicate.message.includes(accountSelector({ email: EMAIL, appId: secondAppId })))

console.log('Refusing SMTP authentication when the server does not offer STARTTLS')
const imapServer = net.createServer((socket) => {
  socket.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] local test server\r\n')
  let buffer = ''
  let authTag = ''
  socket.on('data', (chunk) => {
    buffer += chunk.toString()
    while (buffer.includes('\r\n')) {
      const end = buffer.indexOf('\r\n')
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      if (authTag) {
        socket.write(`${authTag} OK authenticated\r\n`)
        authTag = ''
        continue
      }
      const [tag, command] = line.split(' ')
      if (command === 'CAPABILITY') socket.write('* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n')
      if (command === 'AUTHENTICATE' && line.split(' ').length === 3) {
        authTag = tag!
        socket.write('+ \r\n')
        continue
      }
      if (command === 'LOGOUT') {
        socket.end(`* BYE goodbye\r\n${tag} OK logout\r\n`)
        continue
      }
      socket.write(`${tag} OK done\r\n`)
    }
  })
})
const smtpCommands: string[] = []
const smtpServer = net.createServer((socket) => {
  socket.write('220 local test server\r\n')
  let buffer = ''
  socket.on('data', (chunk) => {
    buffer += chunk.toString()
    while (buffer.includes('\r\n')) {
      const end = buffer.indexOf('\r\n')
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      smtpCommands.push(line.split(' ')[0]!)
      if (line.startsWith('EHLO')) socket.write('250-localhost\r\n250 AUTH PLAIN LOGIN\r\n')
      else socket.write('454 TLS unavailable\r\n')
    }
  })
})
await Promise.all([
  new Promise<void>((resolve) => imapServer.listen(0, '127.0.0.1', resolve)),
  new Promise<void>((resolve) => smtpServer.listen(0, '127.0.0.1', resolve)),
])
cleanup.defer(() => imapServer.close())
cleanup.defer(() => smtpServer.close())
const insecureSmtp = await loginImap({
  email: 'tls-test@example.com',
  password: PASSWORD,
  imapHost: '127.0.0.1',
  imapPort: (imapServer.address() as AddressInfo).port,
  tls: false,
  smtpHost: '127.0.0.1',
  smtpPort: (smtpServer.address() as AddressInfo).port,
  signal,
})
assert.ok(insecureSmtp instanceof AuthError)
assert.ok(insecureSmtp.reason.startsWith('SMTP connection failed'), insecureSmtp.reason)
assert.ok(smtpCommands.includes('STARTTLS'))
assert.ok(!smtpCommands.includes('AUTH'))
console.log('Password CalDAV discovery, account selection, and event lifecycle verified')

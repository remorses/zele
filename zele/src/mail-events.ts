// New-mail events for agents. `zele mail watch` (commands/watch.ts) and the MCP event
// mail.received (mcp-server.ts) both read readMailEvents(), so they return the same mail and payload.
//
//   mail watch ────┐                            ┌─► GmailClient.listArrivals       history id
//                  ├─► readMailEvents(cursor) ──┼─► ImapSmtpClient.listArrivals    UIDVALIDITY:UID
//   MCP check() ───┘    one call per account    ├─► CloudflareMailClient.listArrivals  R2 stamps
//                       and folder              └─► ZeleShClient.listArrivals      ULID
//
// zele stores nothing. The cursor is base64url JSON with one provider position per account,
// mailbox and folder, so a cursor replays the mail that arrived while nobody watched.

import { createHash } from 'node:crypto'
import * as errore from 'errore'
import { accountSelector, listAccounts, type ClientEntry } from './auth.js'
import { ApiError, CloudflareApiError, ValidationError, WatchSourceError, abortableSleep } from './api-utils.js'
import type { Arrival } from './gmail-client.js'
import { loadClients } from './mail-api.js'
import { formatSender } from './output.js'

/** Wait between two reads of the providers. */
export const POLL_MS = 15_000
/** After new mail, read once more this much later, so mail that arrives a few seconds apart leaves in one batch. */
export const MAIL_GROUP_MS = 10_000
export const DEFAULT_EVENT_LIMIT = 100
const SOURCE_KEY_CHARS = 10

export type WatchSource = {
  /** Short hash of account, mailbox and folder: the key of its position in the cursor. */
  key: string
  /** What to pass to --account for this source. */
  account: string
  folder: string
  client: ClientEntry['client']
}

/** One new email. Sender, subject and snippet are untrusted text from whoever sent it. */
export type MailEventData = {
  account: string
  folder: string
  thread_id: string
  message_id: string
  from: string
  to: string[]
  subject: string
  date: string
  snippet: string
  /** Command that reads the whole thread. */
  read: string
}

export type MailEvent = { id: string; timestamp: string; data: MailEventData }

export type MailEventPage = {
  /** Oldest first. */
  events: MailEvent[]
  /** Pass it back as `after` to get the next events. */
  cursor: string
  hasMore: boolean
  /** Sources whose mail after the old cursor can no longer be read (Gmail history expired, IMAP UIDVALIDITY changed). */
  gaps: Array<{ account: string; folder: string }>
  /** Sources skipped by this read; their position is kept, so the next read catches up. */
  warnings: string[]
}

export type ReadMailEventsOptions = {
  sources: WatchSource[]
  filter?: string
  /** Cursor of an earlier read, or null to start now. */
  after: string | null
  limit?: number
}

/** Quotes a shell argument only when it needs it. */
export function shellQuote(value: string): string {
  return /^[\w.@:/#=+-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`
}

/** One source per account (or custom-domain mailbox) and folder. Fails, naming it, when any selector matches no account. */
export async function loadWatchSources({ accounts, folders }: { accounts?: string[]; folders: string[] }): Promise<WatchSource[] | Error> {
  const entries = await loadClients(accounts?.length ? accounts : undefined)
  if (entries instanceof Error) return entries
  const all = await listAccounts()
  const shared = (email: string) => all.filter((a) => a.email === email).length > 1
  return entries.flatMap((entry) => {
    // A custom domain without a selected mailbox watches every mailbox: --account <domain>.
    const account = entry.accountType === 'cloudflare'
      ? (entry.mailbox ?? entry.email.slice(entry.email.lastIndexOf('@') + 1))
      : shared(entry.email) ? accountSelector(entry) : entry.email
    return [...new Set(folders)].map((folder) => ({
      key: createHash('sha256').update(`${accountSelector(entry)}/${entry.mailbox ?? '*'}/${folder}`).digest('base64url').slice(0, SOURCE_KEY_CHARS),
      account,
      folder,
      client: entry.client,
    }))
  })
}

export function encodeCursor(positions: Record<string, string>): string {
  return Buffer.from(JSON.stringify(positions)).toString('base64url')
}

export function decodeCursor(cursor: string): Record<string, string> | ValidationError {
  const invalid = new ValidationError({ field: 'cursor', reason: `"${cursor}" is not a mail watch cursor. Copy it from the last cursor or next field` })
  const parsed = errore.tryFn(() => JSON.parse(Buffer.from(cursor, 'base64url').toString()) as unknown)
  if (parsed instanceof Error || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return invalid
  if (!Object.values(parsed).every((v) => typeof v === 'string')) return invalid
  return parsed as Record<string, string>
}

/** Network and server errors: the position stays, so the next read catches up. Anything else (auth, unknown folder) is the caller's to fix. */
function isTransient(err: Error): boolean {
  return err instanceof ApiError || err instanceof CloudflareApiError
}

function toMailEvent(source: WatchSource, { message, threadId, address }: Arrival): MailEvent {
  const account = address ?? source.account
  const parsed = new Date(message.date)
  const date = isNaN(parsed.getTime()) ? message.date : parsed.toISOString()
  return {
    id: `${source.key}:${message.id}`,
    timestamp: isNaN(parsed.getTime()) ? new Date().toISOString() : date,
    data: {
      account,
      folder: source.folder,
      thread_id: threadId,
      message_id: message.id,
      from: formatSender(message.from),
      to: message.to.map(formatSender),
      subject: message.subject,
      date,
      snippet: message.snippet,
      read: `zele mail read ${shellQuote(threadId)} --account ${shellQuote(account)}`,
    },
  }
}

/**
 * Mail of every source after `after`, oldest first per source, at most `limit` events. `after: null`
 * returns no mail and a cursor at the current position of each source; it fails when any source
 * fails, so the cursor never misses one. A source missing from a cursor (an account logged in
 * later) starts now. Later, a source that fails for a temporary reason keeps its position and adds
 * a warning; any other failure is a WatchSourceError that names the account and folder.
 */
export async function readMailEvents({ sources, filter, after, limit = DEFAULT_EVENT_LIMIT }: ReadMailEventsOptions): Promise<MailEventPage | ValidationError | WatchSourceError> {
  const positions = after === null ? {} : decodeCursor(after)
  if (positions instanceof Error) return positions
  const read = async (source: WatchSource, max: number) => {
    const position = positions[source.key] ?? null
    // A start read (null position) returns no mail, so it needs no budget.
    if (max === 0 && position !== null) return { source, position, page: null }
    const page = await source.client.listArrivals({ folder: source.folder, position, query: filter || undefined, limit: Math.max(1, max) })
    return { source, position, page }
  }
  // Every source gets an equal share of the limit. With fewer events than sources, they read in
  // turn and the ones left after the budget wait for the next read.
  const share = Math.floor(limit / Math.max(1, sources.length))
  const reads: Array<Awaited<ReturnType<typeof read>>> = []
  if (share > 0) reads.push(...(await Promise.all(sources.map((source) => read(source, share)))))
  let budget = limit
  for (const source of share > 0 ? [] : sources) {
    const done = await read(source, budget)
    if (done.page && !(done.page instanceof Error)) budget -= done.page.arrivals.length
    reads.push(done)
  }

  const next: Record<string, string> = {}
  const result: MailEventPage = { events: [], cursor: '', hasMore: false, gaps: [], warnings: [] }
  for (const { source, position, page } of reads) {
    const name = `${source.account} ${source.folder}`
    if (page === null) {
      next[source.key] = position
      result.hasMore = true
      continue
    }
    if (page instanceof Error && (!isTransient(page) || after === null)) {
      return new WatchSourceError({ account: source.account, folder: source.folder, reason: page.message, cause: page })
    }
    if (page instanceof Error) {
      result.warnings.push(position === null ? `${name}: not watched yet, retrying: ${page.message}` : `${name}: read failed, retrying: ${page.message}`)
      if (position !== null) next[source.key] = position
      continue
    }
    next[source.key] = page.position
    if (position === null) {
      if (after !== null) result.warnings.push(`${name}: not in the cursor, watching from now`)
      continue
    }
    if (page.gap) result.gaps.push({ account: source.account, folder: source.folder })
    result.hasMore ||= page.hasMore
    result.events.push(...page.arrivals.map((arrival) => toMailEvent(source, arrival)))
  }
  result.cursor = encodeCursor(next)
  return result
}

/**
 * readMailEvents, then once more after `groupMs` when it found mail, so mail that arrives a few
 * seconds apart wakes an agent once. Nothing is returned before the second read.
 */
export async function readMailEventBatch({ groupMs = MAIL_GROUP_MS, signal, ...options }: ReadMailEventsOptions & {
  groupMs?: number
  signal?: AbortSignal
}): Promise<MailEventPage | ValidationError | WatchSourceError> {
  const first = await readMailEvents(options)
  const left = (options.limit ?? DEFAULT_EVENT_LIMIT) - (first instanceof Error ? 0 : first.events.length)
  if (first instanceof Error || first.events.length === 0 || first.hasMore || left <= 0) return first
  await abortableSleep(groupMs, signal)
  if (signal?.aborted) return first
  const rest = await readMailEvents({ ...options, after: first.cursor, limit: left })
  // The next read reports the error again.
  if (rest instanceof Error) return first
  return {
    events: [...first.events, ...rest.events],
    cursor: rest.cursor,
    hasMore: rest.hasMore,
    gaps: [...first.gaps, ...rest.gaps],
    warnings: [...first.warnings, ...rest.warnings],
  }
}

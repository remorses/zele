// CloudflareMailClient: mail on a custom domain set up with `zele domain setup` (see cloudflare-api.ts).
//
// The user's R2 bucket holds one mailbox per address: keys are <domain>/<mailbox>/<folder>/<stamp>.<index>.
// Stamps count down, so one R2 list returns the newest mail first, and the index in each key holds the list fields:
//
//   mail list   ─► GET  r2/buckets/zele-domain-mail/objects?prefix=<domain>/<mailbox>/inbox/&start_after=<key>
//   mail read   ─► list <domain>/<mailbox>/<folder>/<stamp>. to find the key, GET it, parse with postal-mime
//   mail send   ─► POST email/sending/send_raw, then PUT <domain>/<mailbox>/sent/<stamp>.<index>
//   archive     ─► GET + PUT <domain>/<mailbox>/archive/<stamp>.<index> + DELETE (R2 has no rename)
//
// A client reads one selected address (one prefix) or the whole domain: one delimited list
// finds the mailboxes, then each is listed and the results are merged by stamp.
// R2 can only narrow a list by key prefix. Filters run here, on the key index of each listed
// object. The index holds the delivery default; a second list reads explicit flags by stamp.
// drafts/ holds only what mail apps save; the CLI has no draft commands for custom domains.

import { randomUUID } from 'node:crypto'
import type Cloudflare from 'cloudflare'
import type { ObjectListResponse } from 'cloudflare/resources/r2/buckets/objects'
import PostalMime from 'postal-mime'
import * as errore from 'errore'
import {
  ApiError,
  AuthError,
  CloudflareApiError,
  CloudflareAuthError,
  EmptyThreadError,
  NotFoundError,
  SendUncertainError,
  UnsupportedError,
  ValidationError,
  isTruthy,
  mapConcurrent,
} from './api-utils.js'
import type { AccountId } from './auth.js'
import {
  BUCKET_NAME,
  CLOUDFLARE_FOLDERS,
  isCloudflareFolder,
  isStamp,
  cfCall,
  cloudflareError,
  cloudflareErrorCodes,
  cloudflareStatus,
  decodeKeyIndex,
  workerUpdateHint,
  decodeMailbox,
  encodeMailbox,
  folderPrefix,
  formatThreadId,
  listMailboxes,
  messageKey,
  newStamp,
  parseObjectKey,
  parseThreadId,
  rawHeaderGetter,
  seenBody,
  seenPrefix,
  unreadFromSize,
  stampPrefix,
  stampTime,
  type CloudflareFolder,
  type KeyIndex,
  type MessageLocation,
} from './cloudflare-api.js'
import { buildOutgoingMime, checkThreadLatestSeen, replySubject, resolveReplyRecipients, threadAnchor, type SentInThread, type ThreadReplyEnvelope } from './email-utils.js'
import { type ParsedMessage, type ThreadListItem, type ThreadListResult, type ThreadResult, type Arrival, type ArrivalPage, type ListArrivalsOptions } from './gmail-client.js'
import { renderEmailBody } from './output.js'
import { parseRawMessage } from './zele-sh-client.js'

export interface CloudflareAccess {
  cf: Cloudflare
  accountId: string
  domain: string
  workerVersion?: number
}

export interface CloudflareSentMessage {
  /** The From address. Replies arrive in its mailbox. */
  from: string
  id: string
  threadId: string
  labelIds: string[]
  accepted: string[]
  rejected: string[]
  warnings: string[]
}

type Recipient = { name?: string; email: string }
type Attachment = { filename: string; mimeType: string; content: Buffer }
type Fail = AuthError | CloudflareAuthError | CloudflareApiError | NotFoundError | ApiError

/** R2 REST list maximum. */
const MAX_PAGE_SIZE = 1000
/** Page size of filtered lists and watch polls: one call checks this many messages. */
const LIST_BATCH = 100
/** A filtered list stops after scanning this many messages per mailbox and returns a page token. */
const MAX_SEARCH_SCANNED = 1000
/** Mailboxes listed at the same time by a domain-wide list or watch. */
const MAILBOX_CONCURRENCY = 4
/** Watch re-checks messages this much older than the newest one seen: a Worker can store mail a moment after a newer stamp. */
const WATCH_OVERLAP_MS = 60_000
/** Sorts after every base64url index char, so start_after <prefix><stamp>.~ skips exactly that message. */
const AFTER_INDEX = '~'
/** Bytes read from the start of a raw message to build its key index. */
const HEADER_SCAN_BYTES = 64 * 1024

const HTTP_TOO_MANY_REQUESTS = 429
const HTTP_SERVER_ERROR = 500
const HTTP_NOT_FOUND = 404
/** Cloudflare error codes of send_raw that need a specific hint. */
const SEND_PLAN_RESTRICTED = 10208
const SEND_SENDER_NOT_CONFIGURED = 10204
const SEND_NOT_READY = 10206
const SEND_RECIPIENT_SUPPRESSED = 10205

function unsupported(feature: string) {
  return new UnsupportedError({ feature, accountType: 'cloudflare', hint: 'Custom-domain mailboxes support list, read, read-mark, unread-mark, send, reply, forward, archive, trash and watch.' })
}

function domainOf(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1).toLowerCase()
}

/** List fields from a key index, decoded like a real header block (RFC 2047 words, address lists). */
async function parseKeyIndex(index: KeyIndex) {
  const block = [
    ['From', index.f],
    ['To', index.t],
    ['Cc', index.c],
    ['Subject', index.s],
    ['In-Reply-To', index.r],
  ]
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}: ${value}`)
    .join('\r\n')
  const headers = await PostalMime.parse(block + '\r\n\r\n')
  return { headers, hasAttachments: index.m === 1 }
}

function senders(addresses: Array<{ name?: string; address?: string; group?: Array<{ name?: string; address?: string }> }> | undefined): Recipient[] {
  return (addresses ?? [])
    .flatMap((a) => (a.group ? a.group : [a]))
    .filter((a) => a.address)
    .map((a) => ({ name: a.name || undefined, email: a.address! }))
}

function labelsFor(folder: CloudflareFolder, unread: boolean): string[] {
  const labels: string[] = []
  if (folder !== 'archive') labels.push(folder === 'drafts' ? 'DRAFT' : folder.toUpperCase())
  if (unread) labels.push('UNREAD')
  return labels
}

type ListedMessage = { key: string; location: MessageLocation; thread: ThreadListItem }

export class CloudflareMailClient {
  private readonly account: AccountId
  /** The selected address, or null for every mailbox on the domain. */
  private readonly mailbox: string | null
  private readonly loadAccess: () => Promise<CloudflareAccess | CloudflareAuthError | ApiError>
  private warnedOutdated = false

  constructor({ account, mailbox, loadAccess }: { account: AccountId; mailbox: string | null; loadAccess: () => Promise<CloudflareAccess | CloudflareAuthError | ApiError> }) {
    this.account = account
    this.mailbox = mailbox?.toLowerCase() ?? null
    this.loadAccess = loadAccess
  }

  private get domain() {
    return domainOf(this.account.email)
  }

  /** The address new mail is sent and filed as: the selected one, else the account's default address. */
  private get identity() {
    return this.mailbox ?? this.account.email.toLowerCase()
  }

  private address(mailbox: string) {
    return `${decodeMailbox(mailbox)}@${this.domain}`
  }

  // ── R2 primitives ──

  /** Encoded mailboxes this client lists: the selected one, or every mailbox that has mail. */
  private async mailboxes(access: CloudflareAccess) {
    if (this.mailbox === null) return listMailboxes({ cf: access.cf, accountId: access.accountId, domain: this.domain })
    const mailbox = encodeMailbox(this.mailbox)
    if (mailbox === null) return new ValidationError({ field: '--account', reason: `${this.mailbox} is not a valid mailbox address` })
    return [mailbox]
  }

  /** One list call. Only start_after pagination: it resumes after any key, so page tokens can be stamps. */
  private async listPage({ access, prefix, startAfter, perPage }: { access: CloudflareAccess; prefix: string; startAfter?: string; perPage: number }) {
    const page = await cfCall({
      action: 'R2 list',
      domain: this.domain,
      run: () =>
        access.cf.r2.buckets.objects.list(BUCKET_NAME, {
          account_id: access.accountId,
          prefix,
          per_page: perPage,
          start_after: startAfter,
        }),
    })
    if (page instanceof Error) return page
    // is_truncated is in the REST response but not in the SDK type.
    const info = page.result_info as { cursor?: string; is_truncated?: boolean } | undefined
    const objects = page.result
    const lastKey = objects.at(-1)?.key ?? null
    return { objects, lastKey, more: lastKey !== null && (info?.is_truncated ?? Boolean(info?.cursor)) }
  }

  /**
   * Finds a message by its ID. The mailbox never changes; the folder in the ID is tried first
   * (one list call), then the other folders of the same mailbox (up to three more calls).
   */
  private async locate({ access, messageId }: { access: CloudflareAccess; messageId: string }) {
    const id = parseThreadId(messageId)
    if (!id || (this.mailbox && id.mailbox !== encodeMailbox(this.mailbox))) return new NotFoundError({ resource: `message ${messageId} (custom-domain IDs look like hello:inbox:8204...-1a2b3c4d)` })
    for (const folder of [id.folder, ...CLOUDFLARE_FOLDERS.filter((f) => f !== id.folder)]) {
      const page = await cfCall({
        action: 'R2 list',
        domain: this.domain,
        run: () => access.cf.r2.buckets.objects.list(BUCKET_NAME, { account_id: access.accountId, prefix: stampPrefix({ domain: this.domain, mailbox: id.mailbox, folder, stamp: id.stamp }), per_page: 1 }),
      })
      if (page instanceof Error) return page
      const key = page.result[0]?.key
      const location = key ? parseObjectKey(key) : null
      if (key && location) return { key, location }
    }
    return new NotFoundError({ resource: `message ${messageId}` })
  }

  private async getObject({ access, key }: { access: CloudflareAccess; key: string }) {
    return access.cf.r2.buckets.objects
      .get(key, { account_id: access.accountId, bucket_name: BUCKET_NAME })
      .then((r) => r.arrayBuffer())
      .catch((err: unknown) => cloudflareError({ action: 'R2 read', domain: this.domain, err }))
  }

  private async putObject({ access, key, raw, contentType = 'message/rfc822' }: { access: CloudflareAccess; key: string; raw: ArrayBuffer | Buffer; contentType?: string }) {
    const body = raw instanceof ArrayBuffer ? raw : new Uint8Array(raw)
    return cfCall({
      action: 'R2 write',
      domain: this.domain,
      run: () =>
        access.cf.r2.buckets.objects.upload(key, body, { account_id: access.accountId, bucket_name: BUCKET_NAME }, {
          headers: { 'content-type': contentType },
        }),
    })
  }

  /** Loads access and warns once per client when the Worker saved for the domain is older than this zele. */
  private async access() {
    const access = await this.loadAccess()
    if (access instanceof Error || this.warnedOutdated) return access
    this.warnedOutdated = true
    const hint = workerUpdateHint({ domain: this.domain, workerVersion: access.workerVersion })
    if (hint) console.warn(`# ${hint}`)
    return access
  }

  /** Read only the stamp range of this message page. Other folders may have flags in that range. */
  private async readFlags({ access, mailbox, stamps }: { access: CloudflareAccess; mailbox: string; stamps: string[] }) {
    const first = stamps[0]!
    const last = stamps.at(-1)!
    const prefix = seenPrefix({ domain: this.domain, mailbox })
    const flags = new Map<string, boolean>()
    // start_after is exclusive. A shorter prefix includes the first stamp.
    let startAfter = prefix + first.slice(0, -1)
    while (true) {
      const page = first === last
        ? await this.listPage({ access, prefix: prefix + first, perPage: 1 })
        : await this.listPage({ access, prefix, startAfter, perPage: MAX_PAGE_SIZE })
      if (page instanceof Error) return page
      for (const object of page.objects) {
        const stamp = object.key?.slice(prefix.length)
        if (!stamp || !isStamp(stamp)) continue
        if (stamp > last) return flags
        const unread = unreadFromSize(Number(object.size))
        if (unread !== undefined) flags.set(stamp, unread)
      }
      if (first === last || !page.more || !page.lastKey || page.lastKey >= prefix + last) return flags
      // Skip gaps filled with other folders' marks. Resume at the next requested stamp.
      const next = stamps.find((stamp) => prefix + stamp > page.lastKey!)
      if (!next) return flags
      const resume = prefix + next.slice(0, -1)
      startAfter = resume > page.lastKey ? resume : page.lastKey
    }
  }

  /** List items of one R2 page, newest first, with the full key of each. Objects zele did not write are skipped. */
  private async toListItems(objects: ObjectListResponse[]): Promise<ListedMessage[]> {
    const items = await Promise.all(
      objects.map(async (object) => {
        const key = object.key ?? ''
        const parsed = parseObjectKey(key)
        if (!parsed) return null
        const { index, ...location } = parsed
        return { key, location, thread: await this.toListItem({ location, index }) }
      }),
    )
    return items.filter(isTruthy)
  }

  private async toListItem({ location, index }: { location: MessageLocation; index: string }): Promise<ThreadListItem> {
    const fields = decodeKeyIndex(index)
    const { headers, hasAttachments } = await parseKeyIndex(fields)
    const unread = fields.u === 1
    return {
      id: formatThreadId(location),
      historyId: null,
      snippet: headers.subject ?? '',
      subject: headers.subject || '(no subject)',
      from: senders(headers.from ? [headers.from] : [])[0] ?? { email: '' },
      to: senders(headers.to),
      cc: senders(headers.cc),
      deliveredTo: fields.rt?.toLowerCase(),
      date: stampTime(location.stamp).toISOString(),
      labelIds: labelsFor(location.folder, unread),
      unread,
      starred: false,
      sent: location.folder === 'sent',
      messageCount: 1,
      inReplyTo: headers.inReplyTo ?? null,
      hasAttachments,
      listUnsubscribe: null,
      listUnsubscribePost: null,
    }
  }

  // ── Read ──

  /**
   * Matches of one mailbox folder, newest first, after the stamp `after`. Stops at maxResults
   * matches or MAX_SEARCH_SCANNED scanned messages. `position` is the last stamp checked, or
   * null when the folder has nothing more: every match up to it is in `matches`.
   */
  private async scanMailbox({ access, mailbox, folder, terms, maxResults, after }: {
    access: CloudflareAccess
    mailbox: string
    folder: CloudflareFolder
    terms: QueryTerm[]
    maxResults: number
    after?: string
  }) {
    const prefix = folderPrefix({ domain: this.domain, mailbox, folder })
    const matches: ListedMessage[] = []
    let startAfter = after ? `${prefix}${after}.${AFTER_INDEX}` : undefined
    let lastStamp: string | null = null
    const headers = terms.filter((term) => term.field !== 'is')
    let scanned = 0
    while (true) {
      const perPage = terms.length > 0 ? LIST_BATCH : Math.min(maxResults - matches.length, MAX_PAGE_SIZE)
      const page = await this.listPage({ access, prefix, startAfter, perPage })
      if (page instanceof Error) return page
      const items = await this.toListItems(page.objects)
      const stamps = items.filter((item) => matchesQuery(item.thread, headers)).map((item) => item.location.stamp)
      const flags = stamps.length ? await this.readFlags({ access, mailbox, stamps }) : new Map<string, boolean>()
      if (flags instanceof Error) return flags
      for (const [i, item] of items.entries()) {
        item.thread.unread = flags.get(item.location.stamp) ?? item.thread.unread
        item.thread.labelIds = labelsFor(folder, item.thread.unread)
        lastStamp = item.location.stamp
        if (!matchesQuery(item.thread, terms)) continue
        matches.push(item)
        if (matches.length < maxResults) continue
        const atEnd = i === items.length - 1 && !page.more
        return { matches, position: atEnd ? null : lastStamp }
      }
      scanned += page.objects.length
      if (!page.more) return { matches, position: null }
      if (scanned >= MAX_SEARCH_SCANNED && lastStamp) return { matches, position: lastStamp }
      startAfter = page.lastKey ?? undefined
    }
  }

  /**
   * Lists newest first. Each mailbox is scanned on its own (see scanMailbox) and the results
   * are merged by stamp. A merged match is safe to return only up to the earliest position
   * where a mailbox stopped, so the page token is the last returned stamp or that position.
   * Stamps order all mailboxes the same way, so one token resumes every mailbox.
   */
  async listThreads({
    query,
    folder = 'inbox',
    maxResults = 25,
    pageToken,
  }: {
    query?: string
    folder?: string
    maxResults?: number
    labelIds?: string[]
    pageToken?: string
  } = {}): Promise<ThreadListResult | ValidationError | Fail> {
    const box = folder.toLowerCase()
    if (!isCloudflareFolder(box)) return { threads: [], rawThreads: [], nextPageToken: null }
    if (pageToken && !isStamp(pageToken)) return new ValidationError({ field: '--page', reason: `${pageToken} is not a custom-domain page token` })
    const access = await this.access()
    if (access instanceof Error) return access
    const mailboxes = await this.mailboxes(access)
    if (mailboxes instanceof Error) return mailboxes

    const terms = parseQuery(query)
    const delivered = terms.filter((t) => t.field === 'deliveredto')
    const wanted = mailboxes.filter((m) => delivered.every((t) => this.address(m).includes(t.value)))
    const scans = await mapConcurrent(wanted, (mailbox) => this.scanMailbox({ access, mailbox, folder: box, terms, maxResults, after: pageToken }), MAILBOX_CONCURRENCY)
    if (scans instanceof Error) return scans

    const bound = scans.map((s) => s.position).filter(isTruthy).sort().at(0) ?? null
    const merged = scans
      .flatMap((s) => s.matches)
      .filter((m) => bound === null || m.location.stamp <= bound)
      .sort((a, b) => (a.location.stamp < b.location.stamp ? -1 : 1))
    const page = merged.slice(0, maxResults)
    const more = merged.length > maxResults || bound !== null
    const nextPageToken = !more ? null : page.length === maxResults ? page.at(-1)!.location.stamp : bound
    return { threads: page.map((m) => m.thread), rawThreads: [], nextPageToken }
  }

  async getThread({ threadId }: { threadId: string; skipCache?: boolean; headersOnly?: boolean }): Promise<ThreadResult | Fail> {
    const loaded = await this.load({ messageId: threadId })
    if (loaded instanceof Error) return loaded
    return toThreadResult(loaded.message)
  }

  async getMessage({ messageId }: { messageId: string }): Promise<ParsedMessage | Fail> {
    const loaded = await this.load({ messageId })
    if (loaded instanceof Error) return loaded
    return loaded.message
  }

  /** Downloads and parses one message. Also returns its location and key index. */
  private async load({ messageId }: { messageId: string }) {
    const access = await this.access()
    if (access instanceof Error) return access
    const found = await this.locate({ access, messageId })
    if (found instanceof Error) return found
    return this.loadKey({ access, messageId, ...found })
  }

  private async loadKey({ access, messageId, key, location }: { access: CloudflareAccess; messageId: string; key: string; location: MessageLocation }) {
    const raw = await this.getObject({ access, key })
    if (raw instanceof Error) return raw
    const index = decodeKeyIndex(parseObjectKey(key)?.index ?? '')
    const flags = await this.readFlags({ access, mailbox: location.mailbox, stamps: [location.stamp] })
    if (flags instanceof Error) return flags
    const unread = flags.get(location.stamp) ?? index.u === 1
    const parsed = await errore.tryAsync({
      try: () =>
        parseRawMessage({
          raw,
          meta: {
            messageId,
            receivedAt: stampTime(location.stamp).toISOString(),
            fromEmail: '',
            fromName: '',
            subject: '',
            snippet: '',
            messageIdHeader: '',
            folder: 'archive',
            unread,
            starred: false,
          },
        }),
      catch: (err) => new ApiError({ reason: `Failed to parse message ${messageId}: ${String(err)}`, cause: err }),
    })
    if (parsed instanceof Error) return parsed
    const message: ParsedMessage = { ...parsed, snippet: (parsed.textBody ?? '').slice(0, 200).replace(/\s+/g, ' ').trim(), labelIds: labelsFor(location.folder, unread) }
    return { message, location, index }
  }

  private async getRawBytes({ messageId }: { messageId: string }): Promise<ArrayBuffer | Fail> {
    const access = await this.access()
    if (access instanceof Error) return access
    const found = await this.locate({ access, messageId })
    if (found instanceof Error) return found
    return this.getObject({ access, key: found.key })
  }

  async getRawMessage({ messageId }: { messageId: string }): Promise<string | Fail> {
    const raw = await this.getRawBytes({ messageId })
    if (raw instanceof Error) return raw
    return new TextDecoder().decode(raw)
  }

  async getAttachment({ messageId, attachmentId }: { messageId: string; attachmentId: string }): Promise<string | Fail> {
    const raw = await this.getRawBytes({ messageId })
    if (raw instanceof Error) return raw
    const email = await errore.tryAsync({
      try: () => PostalMime.parse(raw, { attachmentEncoding: 'base64' }),
      catch: (err) => new ApiError({ reason: `Failed to parse message ${messageId}: ${String(err)}`, cause: err }),
    })
    if (email instanceof Error) return email
    const attachment = email.attachments[Number(attachmentId)]
    if (!attachment || typeof attachment.content !== 'string') return new NotFoundError({ resource: `attachment ${attachmentId} in message ${messageId}` })
    return attachment.content
  }

  // ── Folders: a move is copy + delete. Mailbox, stamp and key index stay, only the folder changes ──

  private async move({ threadId, to }: { threadId: string; to: CloudflareFolder }): Promise<void | Fail> {
    const access = await this.access()
    if (access instanceof Error) return access
    const found = await this.locate({ access, messageId: threadId })
    if (found instanceof Error) return found
    if (found.location.folder === to) return
    const raw = await this.getObject({ access, key: found.key })
    if (raw instanceof Error) return raw
    const index = found.key.slice(stampPrefix({ domain: this.domain, ...found.location }).length)
    const put = await this.putObject({ access, key: stampPrefix({ domain: this.domain, ...found.location, folder: to }) + index, raw })
    if (put instanceof Error) return put
    const deleted = await cfCall({
      action: 'R2 delete',
      domain: this.domain,
      run: () => access.cf.r2.buckets.objects.delete(found.key, { account_id: access.accountId, bucket_name: BUCKET_NAME }),
    })
    if (deleted instanceof Error) return deleted
  }

  async archive({ threadIds }: { threadIds: string[] }): Promise<void | Fail> {
    for (const threadId of threadIds) {
      const moved = await this.move({ threadId, to: 'archive' })
      if (moved instanceof Error) return moved
    }
  }

  trash({ threadId }: { threadId: string }) {
    return this.move({ threadId, to: 'trash' })
  }

  untrash({ threadId }: { threadId: string }) {
    return this.move({ threadId, to: 'inbox' })
  }

  private async mark({ threadIds, unread }: { threadIds: string[]; unread: boolean }): Promise<void | Fail> {
    const access = await this.access()
    if (access instanceof Error) return access
    for (const messageId of new Set(threadIds)) {
      const found = await this.locate({ access, messageId })
      if (found instanceof Error) return found
      const { mailbox, stamp } = found.location
      const key = seenPrefix({ domain: this.domain, mailbox }) + stamp
      const result = await this.putObject({ access, key, raw: Buffer.from(seenBody(unread)), contentType: 'text/plain' })
      if (result instanceof Error) return result
    }
  }

  markAsRead({ threadIds }: { threadIds: string[] }) {
    return this.mark({ threadIds, unread: false })
  }

  markAsUnread({ threadIds }: { threadIds: string[] }) {
    return this.mark({ threadIds, unread: true })
  }

  async star(_opts: { threadIds: string[] }): Promise<void | UnsupportedError> {
    return unsupported('Stars')
  }

  async unstar(_opts: { threadIds: string[] }): Promise<void | UnsupportedError> {
    return unsupported('Stars')
  }

  async markAsSpam(_opts: { threadIds: string[] }): Promise<void | UnsupportedError> {
    return unsupported('Spam folder')
  }

  async unmarkSpam(_opts: { threadIds: string[] }): Promise<void | UnsupportedError> {
    return unsupported('Spam folder')
  }

  async trashAllSpam(): Promise<{ count: number }> {
    return { count: 0 }
  }

  async getProfile() {
    return { emailAddress: this.identity, messagesTotal: 0, threadsTotal: 0, historyId: '0' }
  }

  async getEmailAliases() {
    return [{ email: this.identity, primary: true }]
  }

  /**
   * New mail of the watched mailboxes (the selected one, or every mailbox, found again on each call
   * so new aliases show up), oldest first. The position is "<newest ms>.<stamp>.<stamp>": the
   * newest message time seen and the stamps seen within WATCH_OVERLAP_MS of it. Each mailbox is
   * listed from the top until a message is older than that window (usually one call), because
   * the Worker can store a message a moment after a newer stamp. R2 keeps all mail, so there is
   * never a gap. The query never changes how much is listed or how far the position moves.
   */
  async listArrivals({ folder, position, query, limit }: ListArrivalsOptions): Promise<ArrivalPage | Fail | ValidationError> {
    const box = folder.toLowerCase()
    if (!isCloudflareFolder(box)) return new ValidationError({ field: '--folder', reason: `custom-domain folders are ${CLOUDFLARE_FOLDERS.join(', ')}` })
    const since = position === null ? null : parseArrivalPosition(position)
    if (since instanceof Error) return since
    type Recent = ListedMessage & { ms: number }

    /** Lists one mailbox from the top until a message is older than cutoff. A null cutoff (start) reads its newest messages. */
    const scanTop = async ({ access, mailbox, cutoff }: { access: CloudflareAccess; mailbox: string; cutoff: number | null }) => {
      const prefix = folderPrefix({ domain: this.domain, mailbox, folder: box })
      const recent: Recent[] = []
      let startAfter: string | undefined
      while (true) {
        const page = await this.listPage({ access, prefix, startAfter, perPage: LIST_BATCH })
        if (page instanceof Error) return page
        for (const item of await this.toListItems(page.objects)) {
          const ms = stampTime(item.location.stamp).getTime()
          if (ms < (cutoff ?? (recent[0]?.ms ?? ms) - WATCH_OVERLAP_MS)) return recent
          recent.push({ ...item, ms })
        }
        if (!page.more) return recent
        startAfter = page.lastKey ?? undefined
      }
    }

    const access = await this.access()
    if (access instanceof Error) return access
    const mailboxes = await this.mailboxes(access)
    if (mailboxes instanceof Error) return mailboxes
    // Folders that were empty so far have only new messages.
    const cutoff = since === null ? null : since.ms === null ? -Infinity : since.ms - WATCH_OVERLAP_MS
    const scans = await mapConcurrent(mailboxes, (mailbox) => scanTop({ access, mailbox, cutoff }), MAILBOX_CONCURRENCY)
    if (scans instanceof Error) return scans
    const recent = scans.flat().sort((a, b) => a.ms - b.ms || (a.location.stamp > b.location.stamp ? -1 : 1))

    const fresh = since === null ? [] : recent.filter((item) => !since.stamps.has(item.location.stamp))
    const page = fresh.slice(0, limit)
    const read = since === null ? recent : page
    const newestMs = Math.max(since?.ms ?? -Infinity, ...read.map((item) => item.ms))
    const stamps = [...(since?.stamps ?? []), ...read.map((item) => item.location.stamp)]
    const next = formatArrivalPosition({ ms: Number.isFinite(newestMs) ? newestMs : null, stamps })

    const terms = parseQuery(query)
    // is:read and is:unread need the loaded message.
    const headerTerms = terms.filter((term) => term.field !== 'is')
    const arrivals: Arrival[] = []
    for (const item of page) {
      if (!matchesQuery(item.thread, headerTerms)) continue
      const loaded = await this.loadKey({ access, messageId: item.thread.id, key: item.key, location: item.location })
      // Deleted since it was listed. Any other error keeps the position, so the next call reads it again.
      if (loaded instanceof CloudflareApiError && cloudflareStatus(loaded.cause) === HTTP_NOT_FOUND) continue
      if (loaded instanceof Error) return loaded
      if (!matchesQuery({ ...item.thread, unread: loaded.message.unread }, terms)) continue
      arrivals.push({ message: loaded.message, threadId: item.thread.id, address: this.address(item.location.mailbox) })
    }
    return { arrivals, position: next, gap: false, hasMore: fresh.length > page.length }
  }

  // ── Send ──

  /**
   * Sends as `identity` (default: the selected address, else the account's default address)
   * and files the Sent copy in its mailbox. fromEmail only changes the From header.
   */
  async sendMessage({
    to,
    subject,
    body,
    cc,
    bcc,
    inReplyTo,
    references,
    attachments,
    fromEmail,
    identity = this.identity,
  }: {
    to: Recipient[]
    subject: string
    body: string
    cc?: Recipient[]
    bcc?: Recipient[]
    inReplyTo?: string
    references?: string
    attachments?: Attachment[]
    fromEmail?: string
    identity?: string
  }): Promise<CloudflareSentMessage | ValidationError | SendUncertainError | Fail> {
    const from = (fromEmail ?? identity).toLowerCase()
    if (domainOf(from) !== this.domain) {
      return new ValidationError({ field: '--from', reason: `${from} is not on ${this.domain}. This account can send from any address @${this.domain}.` })
    }
    const mailbox = encodeMailbox(identity)
    if (mailbox === null) return new ValidationError({ field: '--account', reason: `${identity} is not a valid mailbox address` })
    const access = await this.access()
    if (access instanceof Error) return access

    const format = (list?: Recipient[]) => (list && list.length > 0 ? list.map((r) => (r.name ? `"${r.name}" <${r.email}>` : r.email)).join(', ') : undefined)
    const messageId = `<${randomUUID()}@${this.domain}>`
    const mime = await buildOutgoingMime({ from, to: format(to) ?? '', subject, text: body, cc: format(cc), bcc: format(bcc), inReplyTo, references, attachments, messageId })
    if (mime instanceof Error) return mime

    const recipients = [...to, ...(cc ?? []), ...(bcc ?? [])].map((r) => r.email)
    // No retries: a retried send after an unclear failure can deliver twice. See docs/send-safety.md.
    const sent = await access.cf.emailSending
      .sendRaw({ account_id: access.accountId, from, recipients, mime_message: mime.toString('utf8') }, { maxRetries: 0 })
      .catch((err: unknown) => this.sendError({ err, reference: messageId }))
    if (sent instanceof Error) return sent

    const accepted = [...sent.delivered, ...sent.queued]
    const rejected = [...sent.permanent_bounces, ...sent.suppressed_recipients]
    const warnings: string[] = []
    if (rejected.length > 0) warnings.push(`Message ${messageId} was not delivered to: ${rejected.join(', ')} (bounced or on the suppression list). Do not resend to accepted recipients.`)

    // The send already happened: a failed Sent copy is a warning, never an error.
    const stamp = newStamp()
    const get = rawHeaderGetter(new TextDecoder().decode(mime.subarray(0, HEADER_SCAN_BYTES)))
    const key = messageKey({ domain: this.domain, mailbox, folder: 'sent', stamp, get, envelope: { mf: from } })
    const copy = await this.putObject({ access, key, raw: mime })
    if (copy instanceof Error) warnings.push(`Message ${messageId} was sent, but saving its copy in sent/ failed. Do not resend: ${copy.message}`)
    for (const warning of warnings) console.warn(warning)

    return { from, id: messageId, threadId: formatThreadId({ mailbox, folder: 'sent', stamp }), labelIds: ['SENT'], accepted, rejected, warnings }
  }

  /** 4xx means Cloudflare refused before accepting. 5xx, timeouts and dropped connections are uncertain. */
  private sendError({ err, reference }: { err: unknown; reference: string }) {
    const status = cloudflareStatus(err)
    if (status === undefined || status >= HTTP_SERVER_ERROR) return new SendUncertainError({ reference, cause: err })
    const codes = cloudflareErrorCodes(err)
    const domain = this.domain
    const reason = codes.includes(SEND_PLAN_RESTRICTED)
      ? 'your Cloudflare plan can only send to verified destination addresses. Upgrade to Workers Paid, or verify the recipient at https://dash.cloudflare.com/?to=/:account/email-service/routing'
      : codes.includes(SEND_SENDER_NOT_CONFIGURED)
        ? `${domain} is not set up for Email Sending. Run: zele domain setup ${domain}`
        : codes.includes(SEND_NOT_READY)
          ? `Email Sending for ${domain} is still being set up (DNS). Nothing was sent. Retry in a few minutes, check with: zele domain status ${domain}`
          : codes.includes(SEND_RECIPIENT_SUPPRESSED)
            ? 'a recipient is on the Cloudflare suppression list after a bounce or complaint. Nothing was sent.'
            : status === HTTP_TOO_MANY_REQUESTS
              ? 'Cloudflare rate limit or daily sending limit reached. Nothing was sent. Retry later.'
              : null
    if (reason) return new CloudflareApiError({ action: 'send', reason, cause: err })
    return cloudflareError({ action: 'send', domain, err })
  }

  async resolveThreadReply({
    threadId,
    to,
    cc,
    replyAll = false,
    allowSelf = false,
    seenMessageId,
  }: {
    threadId: string
    to?: Recipient[]
    cc?: Recipient[]
    replyAll?: boolean
    allowSelf?: boolean
    seenMessageId?: string | null
  }) {
    const reply = await this.resolveReply({ threadId, to, cc, replyAll, allowSelf, seenMessageId })
    if (reply instanceof Error) return reply
    return reply.envelope
  }

  /**
   * Recipients and our own address for a reply. Our address is the message's mailbox, never a
   * header: received mail is filed under its SMTP envelope recipient, Sent copies under the
   * address that sent them. Other addresses on the domain, like a colleague's, are normal recipients.
   */
  private async resolveReply({
    threadId,
    to,
    cc,
    replyAll,
    allowSelf,
    seenMessageId,
  }: {
    threadId: string
    to?: Recipient[]
    cc?: Recipient[]
    replyAll: boolean
    allowSelf: boolean
    seenMessageId?: string | null
  }) {
    const loaded = await this.load({ messageId: threadId })
    if (loaded instanceof Error) return loaded
    const messages = [loaded.message]
    const last = threadAnchor(messages)
    if (!last) return new EmptyThreadError({ threadId })
    if (seenMessageId !== undefined) {
      const unseen = checkThreadLatestSeen({ threadId, lastMessageId: last.id, seenMessageId })
      if (unseen) return unseen
    }
    const mailbox = this.address(loaded.location.mailbox)
    // A Sent copy (no rt) has our own From in mf, maybe a --from alias. Received mail's mf is the sender's.
    const sentFrom = !loaded.index.rt && loaded.index.mf && domainOf(loaded.index.mf) === this.domain ? [loaded.index.mf] : []
    const selfAddresses = [this.account.email, mailbox, ...sentFrom]
    const resolution = resolveReplyRecipients({ messages, selfAddresses, threadId, replyAll, explicitTo: to, extraCc: cc, allowSelf })
    if (resolution instanceof Error) return resolution
    const { anchor } = resolution
    const references = [anchor.references, anchor.messageId].filter(Boolean).join(' ')
    const envelope: ThreadReplyEnvelope = {
      to: resolution.to,
      cc: resolution.cc.length > 0 ? resolution.cc : undefined,
      anchorSubject: anchor.subject,
      inReplyTo: anchor.messageId || undefined,
      references: references || undefined,
      source: resolution.source,
    }
    return { envelope, mailbox }
  }

  async sendInThread({
    threadId,
    body,
    to,
    subject,
    cc,
    bcc,
    replyAll = false,
    allowSelf = false,
    fromEmail,
    attachments,
    seenMessageId,
  }: {
    threadId: string
    body: string
    to?: Recipient[]
    subject?: string
    cc?: Recipient[]
    bcc?: Recipient[]
    replyAll?: boolean
    allowSelf?: boolean
    fromEmail?: string
    attachments?: Attachment[]
    seenMessageId?: string | null
  }) {
    const reply = await this.resolveReply({ threadId, to, cc, replyAll, allowSelf, seenMessageId })
    if (reply instanceof Error) return reply
    const { envelope, mailbox } = reply
    const result = await this.sendMessage({
      to: envelope.to,
      subject: subject ?? replySubject(envelope.anchorSubject),
      body,
      cc: envelope.cc,
      bcc,
      inReplyTo: envelope.inReplyTo,
      references: envelope.references,
      attachments,
      fromEmail,
      identity: mailbox,
    })
    if (result instanceof Error) return result
    const sent: SentInThread<CloudflareSentMessage> = {
      message: result,
      to: envelope.to.map((r) => r.email),
      cc: (envelope.cc ?? []).map((r) => r.email),
      bcc: (bcc ?? []).map((r) => r.email),
      recipientSource: envelope.source,
    }
    return sent
  }

  /** Forwards as the message's mailbox, like a reply. */
  async forwardThread({ threadId, to, body, fromEmail }: { threadId: string; to: Array<{ email: string }>; body?: string; fromEmail?: string }) {
    const loaded = await this.load({ messageId: threadId })
    if (loaded instanceof Error) return loaded
    const last = threadAnchor([loaded.message])
    if (!last) return new EmptyThreadError({ threadId })
    const from = last.from.name && last.from.name !== last.from.email ? `${last.from.name} <${last.from.email}>` : last.from.email
    const fullBody = [
      body ?? '',
      '',
      '---------- Forwarded message ----------',
      `From: ${from}`,
      `Date: ${last.date}`,
      `Subject: ${last.subject}`,
      `To: ${last.to.map((t) => t.email).join(', ')}`,
      '',
      renderEmailBody(last.body, last.mimeType),
    ].join('\n')
    return this.sendMessage({ to, subject: `Fwd: ${last.subject}`, body: fullBody, fromEmail, identity: this.address(loaded.location.mailbox) })
  }

  // ── Not available on custom-domain mailboxes ──

  async listLabels() {
    return unsupported('Labels')
  }

  async modifyLabels(_opts: unknown) {
    return unsupported('Labels')
  }

  async listDrafts(_opts?: unknown) {
    return unsupported('Drafts')
  }

  async createDraft(_opts: unknown) {
    return unsupported('Drafts')
  }

  async getDraft(_opts: unknown) {
    return unsupported('Drafts')
  }

  async sendDraft(_opts: unknown) {
    return unsupported('Drafts')
  }

  async deleteDraft(_opts: unknown) {
    return unsupported('Drafts')
  }

  async updateDraft(_opts: unknown) {
    return unsupported('Drafts')
  }

  async createDraftReply(_opts: unknown) {
    return unsupported('Drafts')
  }

  async createDraftForward(_opts: unknown) {
    return unsupported('Drafts')
  }

  async listFolders() {
    return CLOUDFLARE_FOLDERS.map((name) => ({ name, path: name, flags: [] as string[] }))
  }

  async invalidateThreads(_threadIds: string[]): Promise<void> {}
  async invalidateThread(_threadId: string): Promise<void> {}
}

function toThreadResult(message: ParsedMessage): ThreadResult {
  return {
    parsed: {
      id: message.id,
      historyId: null,
      messages: [message],
      subject: message.subject,
      snippet: message.snippet,
      from: message.from,
      date: message.date,
      labelIds: message.labelIds,
      hasUnread: message.unread,
      messageCount: 1,
    },
    raw: {},
  }
}

type ArrivalPosition = { ms: number | null; stamps: Set<string> }

/** "<newest ms>.<stamp>.<stamp>", or "-" while the watched folders were empty. Keeps only stamps inside the overlap window. */
function formatArrivalPosition({ ms, stamps }: { ms: number | null; stamps: string[] }): string {
  if (ms === null) return '-'
  const recent = [...new Set(stamps)].filter((stamp) => stampTime(stamp).getTime() >= ms - WATCH_OVERLAP_MS)
  return [String(ms), ...recent].join('.')
}

function parseArrivalPosition(position: string): ArrivalPosition | ValidationError {
  if (position === '-') return { ms: null, stamps: new Set() }
  const [ms = '', ...stamps] = position.split('.')
  if (!/^\d+$/.test(ms) || !stamps.every(isStamp)) return new ValidationError({ field: 'cursor', reason: `"${position}" is not a custom-domain watch position` })
  return { ms: Number(ms), stamps: new Set(stamps) }
}

const QUERY_FIELDS = ['from', 'to', 'subject', 'deliveredto'] as const
type QueryTerm = { field: (typeof QUERY_FIELDS)[number] | 'text' | 'is'; value: string }

/**
 * Gmail-like subset: from:, to: (To, Cc and the delivered address), subject:, deliveredto:
 * (the delivered address only), is:read, is:unread and plain words. Values can be quoted. All terms must match,
 * as case-insensitive substrings. Other operators are plain text.
 */
export function parseQuery(query = ''): QueryTerm[] {
  const terms: QueryTerm[] = []
  for (const match of query.matchAll(/(?:(from|to|subject|deliveredto):)?(?:"([^"]*)"|(\S+))/gi)) {
    const value = (match[2] ?? match[3] ?? '').trim().toLowerCase()
    if (!value) continue
    if (!match[1] && match[3] && (value === 'is:unread' || value === 'is:read')) {
      terms.push({ field: 'is', value: value.slice(3) })
      continue
    }
    const field = QUERY_FIELDS.find((f) => f === match[1]?.toLowerCase()) ?? 'text'
    terms.push({ field, value })
  }
  return terms
}

export function matchesQuery(thread: ThreadListItem, terms: QueryTerm[]): boolean {
  const people = (list: Recipient[]) => list.flatMap((r) => [r.name ?? '', r.email])
  const fields = {
    from: people([thread.from]),
    to: [...people(thread.to), ...people(thread.cc), thread.deliveredTo ?? ''],
    subject: [thread.subject],
    deliveredto: [thread.deliveredTo ?? ''],
  }
  const text = [...fields.subject, ...fields.from, ...fields.to]
  return terms.every((term) => {
    if (term.field === 'is') return thread.unread === (term.value === 'unread')
    return (term.field === 'text' ? text : fields[term.field]).some((value) => value.toLowerCase().includes(term.value))
  })
}

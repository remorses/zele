// CloudflareMailClient: mail on a custom domain set up with `zele domain setup` (see cloudflare-api.ts).
//
// The user's R2 bucket is the mailbox. Keys are <domain>/<folder>/<stamp>.<index>; stamps count
// down, so one R2 list returns the newest mail first, and the index in each key holds the list fields:
//
//   mail list   ─► GET  r2/buckets/zele-domain-mail/objects?prefix=<domain>/inbox/   (1 call per page)
//   mail read   ─► list <domain>/<folder>/<stamp>. to find the key, GET it, parse with postal-mime
//   mail send   ─► POST email/sending/send_raw, then PUT <domain>/sent/<stamp>.<index>
//   archive     ─► GET + PUT <domain>/archive/<stamp>.<index> + DELETE (R2 has no rename)
//
// There is no unread or star state: every stored message counts as read.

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
  abortableSleep,
} from './api-utils.js'
import type { AccountId } from './auth.js'
import {
  BUCKET_NAME,
  CLOUDFLARE_FOLDERS,
  WORKER_VERSION,
  isCloudflareFolder,
  cfCall,
  cloudflareError,
  cloudflareErrorCodes,
  cloudflareStatus,
  decodeKeyIndex,
  encodeKeyIndex,
  newStamp,
  parseObjectKey,
  parseThreadId,
  rawHeaderGetter,
  stampPrefix,
  stampTime,
  type CloudflareFolder,
} from './cloudflare-api.js'
import { buildOutgoingMime, checkThreadLatestSeen, replySubject, resolveReplyRecipients, threadAnchor, type SentInThread, type ThreadReplyEnvelope } from './email-utils.js'
import { type ParsedMessage, type ThreadListItem, type ThreadListResult, type ThreadResult, type WatchEvent } from './gmail-client.js'
import { renderEmailBody } from './output.js'
import { parseRawMessage } from './zele-sh-client.js'

export interface CloudflareAccess {
  cf: Cloudflare
  accountId: string
  domain: string
}

export interface CloudflareSentMessage {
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

const MAX_PAGE_SIZE = 100
/** `mail search` filters metadata in the CLI, so it stops after scanning this many messages. */
const MAX_SEARCH_SCANNED = 1000
const DEFAULT_WATCH_INTERVAL_MS = 15_000
/** Bytes read from the start of a raw message to build its key index. */
const HEADER_SCAN_BYTES = 64 * 1024

const HTTP_TOO_MANY_REQUESTS = 429
const HTTP_SERVER_ERROR = 500
/** Cloudflare error codes of send_raw that need a specific hint. */
const SEND_PLAN_RESTRICTED = 10208
const SEND_SENDER_NOT_CONFIGURED = 10204
const SEND_NOT_READY = 10206
const SEND_RECIPIENT_SUPPRESSED = 10205

function unsupported(feature: string) {
  return new UnsupportedError({ feature, accountType: 'cloudflare', hint: 'Custom-domain mailboxes support list, read, send, reply, forward, archive, trash and watch.' })
}

function domainOf(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1).toLowerCase()
}

/** List fields from a key index, decoded like a real header block (RFC 2047 words, address lists). */
async function parseKeyIndex(encoded: string) {
  const index = decodeKeyIndex(encoded)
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

function labelsFor(folder: CloudflareFolder): string[] {
  if (folder === 'inbox') return ['INBOX']
  if (folder === 'sent') return ['SENT']
  if (folder === 'trash') return ['TRASH']
  return []
}

export class CloudflareMailClient {
  private readonly account: AccountId
  private readonly loadAccess: () => Promise<CloudflareAccess | CloudflareAuthError | ApiError>
  private warnedOutdated = false

  constructor({ account, loadAccess }: { account: AccountId; loadAccess: () => Promise<CloudflareAccess | CloudflareAuthError | ApiError> }) {
    this.account = account
    this.loadAccess = loadAccess
  }

  private get domain() {
    return domainOf(this.account.email)
  }

  // ── R2 primitives ──

  private async listPage({ access, folder, cursor, limit }: { access: CloudflareAccess; folder: CloudflareFolder; cursor?: string; limit: number }) {
    const page = await cfCall({
      action: 'R2 list',
      domain: this.domain,
      run: () =>
        access.cf.r2.buckets.objects.list(BUCKET_NAME, {
          account_id: access.accountId,
          prefix: `${this.domain}/${folder}/`,
          per_page: Math.min(limit, MAX_PAGE_SIZE),
          cursor,
        }),
    })
    if (page instanceof Error) return page
    return { items: page.result, cursor: page.result_info?.cursor || null }
  }

  /** Full key of a message. The ID has only the stamp, the key also has the index. */
  private async findKey({ access, folder, stamp }: { access: CloudflareAccess; folder: CloudflareFolder; stamp: string }) {
    const page = await cfCall({
      action: 'R2 list',
      domain: this.domain,
      run: () => access.cf.r2.buckets.objects.list(BUCKET_NAME, { account_id: access.accountId, prefix: stampPrefix({ domain: this.domain, folder, stamp }), per_page: 1 }),
    })
    if (page instanceof Error) return page
    const key = page.result[0]?.key
    if (!key) return new NotFoundError({ resource: `message ${folder}:${stamp}` })
    return key
  }

  private async getObject({ access, key }: { access: CloudflareAccess; key: string }) {
    return access.cf.r2.buckets.objects
      .get(key, { account_id: access.accountId, bucket_name: BUCKET_NAME })
      .then((r) => r.arrayBuffer())
      .catch((err: unknown) => cloudflareError({ action: 'R2 read', domain: this.domain, err }))
  }

  private async putObject({ access, folder, stamp, index, raw }: { access: CloudflareAccess; folder: CloudflareFolder; stamp: string; index: string; raw: ArrayBuffer | Buffer }) {
    const body = raw instanceof ArrayBuffer ? raw : new Uint8Array(raw)
    return cfCall({
      action: 'R2 write',
      domain: this.domain,
      run: () =>
        access.cf.r2.buckets.objects.upload(`${stampPrefix({ domain: this.domain, folder, stamp })}${index}`, body, { account_id: access.accountId, bucket_name: BUCKET_NAME }, {
          headers: { 'content-type': 'message/rfc822' },
        }),
    })
  }

  private warnIfWorkerOutdated(items: ObjectListResponse[]) {
    if (this.warnedOutdated) return
    const versions = items.map((i) => Number(i.custom_metadata?.v ?? 0)).filter((v) => v > 0)
    const newest = Math.max(0, ...versions)
    if (newest === 0 || newest === WORKER_VERSION) return
    this.warnedOutdated = true
    console.warn(
      newest < WORKER_VERSION
        ? `# The zele-domain-mail Worker for ${this.domain} is v${newest}, this zele needs v${WORKER_VERSION}. Update it with: zele domain setup ${this.domain}`
        : `# The zele-domain-mail Worker for ${this.domain} is v${newest}, newer than this zele (v${WORKER_VERSION}). Update zele: npm i -g zele`,
    )
  }

  private async toListItem({ item, folder }: { item: ObjectListResponse; folder: CloudflareFolder }): Promise<ThreadListItem> {
    const { stamp, index } = parseObjectKey(item.key ?? '') ?? { stamp: '', index: '' }
    const { headers, hasAttachments } = await parseKeyIndex(index)
    return {
      id: `${folder}:${stamp}`,
      historyId: null,
      snippet: headers.subject ?? '',
      subject: headers.subject || '(no subject)',
      from: senders(headers.from ? [headers.from] : [])[0] ?? { email: '' },
      to: senders(headers.to),
      cc: senders(headers.cc),
      date: stampTime(stamp).toISOString(),
      labelIds: labelsFor(folder),
      unread: false,
      starred: false,
      sent: folder === 'sent',
      messageCount: 1,
      inReplyTo: headers.inReplyTo ?? null,
      hasAttachments,
      listUnsubscribe: null,
      listUnsubscribePost: null,
    }
  }

  // ── Read ──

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
  } = {}): Promise<ThreadListResult | Fail> {
    const box = folder.toLowerCase()
    if (!isCloudflareFolder(box)) return { threads: [], rawThreads: [], nextPageToken: null }
    const access = await this.loadAccess()
    if (access instanceof Error) return access

    const needle = query?.trim().toLowerCase()
    const threads: ThreadListItem[] = []
    let cursor = pageToken
    let scanned = 0
    while (threads.length < maxResults) {
      // Ask only for what still fits, so the returned cursor never skips unseen matches.
      const page = await this.listPage({ access, folder: box, cursor, limit: maxResults - threads.length })
      if (page instanceof Error) return page
      if (box === 'inbox') this.warnIfWorkerOutdated(page.items)
      const items = await Promise.all(page.items.map((item) => this.toListItem({ item, folder: box })))
      const matching = needle ? items.filter((t) => matchesQuery(t, needle)) : items
      threads.push(...matching)
      scanned += page.items.length
      cursor = page.cursor ?? undefined
      if (!cursor || !needle || scanned >= MAX_SEARCH_SCANNED) break
    }
    return { threads, rawThreads: [], nextPageToken: cursor ?? null }
  }

  async getThread({ threadId }: { threadId: string; skipCache?: boolean; headersOnly?: boolean }): Promise<ThreadResult | Fail> {
    const message = await this.getMessage({ messageId: threadId })
    if (message instanceof Error) return message
    return {
      parsed: {
        id: threadId,
        historyId: null,
        messages: [message],
        subject: message.subject,
        snippet: message.snippet,
        from: message.from,
        date: message.date,
        labelIds: message.labelIds,
        hasUnread: false,
        messageCount: 1,
      },
      raw: {},
    }
  }

  async getMessage({ messageId }: { messageId: string }): Promise<ParsedMessage | Fail> {
    const id = parseThreadId(messageId)
    if (!id) return new NotFoundError({ resource: `message ${messageId} (custom-domain IDs look like inbox:8204...-1a2b3c4d)` })
    const raw = await this.getRawBytes({ messageId })
    if (raw instanceof Error) return raw
    const parsed = await errore.tryAsync({
      try: () =>
        parseRawMessage({
          raw,
          meta: {
            messageId,
            receivedAt: stampTime(id.stamp).toISOString(),
            fromEmail: '',
            fromName: '',
            subject: '',
            snippet: '',
            messageIdHeader: '',
            folder: 'archive',
            unread: false,
            starred: false,
          },
        }),
      catch: (err) => new ApiError({ reason: `Failed to parse message ${messageId}: ${String(err)}`, cause: err }),
    })
    if (parsed instanceof Error) return parsed
    return { ...parsed, snippet: (parsed.textBody ?? '').slice(0, 200).replace(/\s+/g, ' ').trim(), labelIds: labelsFor(id.folder) }
  }

  private async getRawBytes({ messageId }: { messageId: string }): Promise<ArrayBuffer | Fail> {
    const id = parseThreadId(messageId)
    if (!id) return new NotFoundError({ resource: `message ${messageId}` })
    const access = await this.loadAccess()
    if (access instanceof Error) return access
    const key = await this.findKey({ access, ...id })
    if (key instanceof Error) return key
    return this.getObject({ access, key })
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

  // ── Folders: a move is copy + delete, so the thread ID changes ──

  private async move({ threadId, to }: { threadId: string; to: CloudflareFolder }): Promise<void | Fail> {
    const id = parseThreadId(threadId)
    if (!id) return new NotFoundError({ resource: `message ${threadId}` })
    if (id.folder === to) return
    const access = await this.loadAccess()
    if (access instanceof Error) return access
    const key = await this.findKey({ access, ...id })
    if (key instanceof Error) return key
    const raw = await this.getObject({ access, key })
    if (raw instanceof Error) return raw
    const put = await this.putObject({ access, folder: to, stamp: id.stamp, index: parseObjectKey(key)?.index ?? '', raw })
    if (put instanceof Error) return put
    const deleted = await cfCall({
      action: 'R2 delete',
      domain: this.domain,
      run: () => access.cf.r2.buckets.objects.delete(key, { account_id: access.accountId, bucket_name: BUCKET_NAME }),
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

  /** Every stored message already counts as read. */
  async markAsRead(_opts: { threadIds: string[] }): Promise<void> {}

  async markAsUnread(_opts: { threadIds: string[] }): Promise<void | UnsupportedError> {
    return unsupported('Unread state')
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
    return { emailAddress: this.account.email, messagesTotal: 0, threadsTotal: 0, historyId: '0' }
  }

  async getEmailAliases() {
    return [{ email: this.account.email, primary: true }]
  }

  /** Polls the newest page. New mail has a smaller stamp than the newest one seen. */
  async *watchInbox({
    folder = 'inbox',
    intervalMs = DEFAULT_WATCH_INTERVAL_MS,
    query,
    signal,
  }: {
    folder?: string
    intervalMs?: number
    query?: string
    signal?: AbortSignal
  } = {}): AsyncGenerator<WatchEvent> {
    const seed = await this.listThreads({ folder, query, maxResults: 1 })
    if (seed instanceof Error) throw seed
    let newest: string | null = seed.threads[0]?.id ?? null
    while (!signal?.aborted) {
      await abortableSleep(intervalMs, signal)
      if (signal?.aborted) return
      const page = await this.listThreads({ folder, query, maxResults: 50 })
      if (page instanceof AuthError || page instanceof CloudflareAuthError) throw page
      if (page instanceof Error) {
        console.error(`# Poll failed for ${this.account.email}, retrying: ${page.message}`)
        continue
      }
      const fresh = page.threads.filter((t) => newest === null || t.id < newest).reverse()
      for (const thread of fresh) {
        newest = thread.id
        const message = await this.getMessage({ messageId: thread.id })
        if (message instanceof AuthError || message instanceof CloudflareAuthError) throw message
        if (message instanceof Error) continue
        yield { account: this.account, type: 'new_message', message, threadId: thread.id }
      }
    }
  }

  // ── Send ──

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
  }): Promise<CloudflareSentMessage | ValidationError | SendUncertainError | Fail> {
    const from = (fromEmail ?? this.account.email).toLowerCase()
    if (domainOf(from) !== this.domain) {
      return new ValidationError({ field: '--from', reason: `${from} is not on ${this.domain}. This account can send from any address @${this.domain}.` })
    }
    const access = await this.loadAccess()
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
    const index = encodeKeyIndex(rawHeaderGetter(new TextDecoder().decode(mime.subarray(0, HEADER_SCAN_BYTES))))
    const copy = await this.putObject({ access, folder: 'sent', stamp, index, raw: mime })
    if (copy instanceof Error) warnings.push(`Message ${messageId} was sent, but saving its copy in sent/ failed. Do not resend: ${copy.message}`)
    for (const warning of warnings) console.warn(warning)

    return { id: messageId, threadId: `sent:${stamp}`, labelIds: ['SENT'], accepted, rejected, warnings }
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
    const thread = await this.getThread({ threadId })
    if (thread instanceof Error) return thread
    const messages = thread.parsed.messages
    const last = threadAnchor(messages)
    if (!last) return new EmptyThreadError({ threadId })
    if (seenMessageId !== undefined) {
      const unseen = checkThreadLatestSeen({ threadId, lastMessageId: last.id, seenMessageId })
      if (unseen) return unseen
    }
    // Every address on the domain is ours (catch-all), so none of them is a reply recipient.
    const selfAddresses = [this.account.email, ...messages.flatMap((m) => [m.from, ...m.to]).map((r) => r.email).filter((e) => domainOf(e) === this.domain)]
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
    return envelope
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
    const envelope = await this.resolveThreadReply({ threadId, to, cc, replyAll, allowSelf, seenMessageId })
    if (envelope instanceof Error) return envelope
    // Reply from the address the mail was sent to, e.g. support@ on a catch-all domain.
    const thread = await this.getThread({ threadId })
    if (thread instanceof Error) return thread
    const receivedAs = thread.parsed.messages.flatMap((m) => m.to).map((r) => r.email.toLowerCase()).find((e) => domainOf(e) === this.domain)
    const result = await this.sendMessage({
      to: envelope.to,
      subject: subject ?? replySubject(envelope.anchorSubject),
      body,
      cc: envelope.cc,
      bcc,
      inReplyTo: envelope.inReplyTo,
      references: envelope.references,
      attachments,
      fromEmail: fromEmail ?? receivedAs,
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

  async forwardThread({ threadId, to, body, fromEmail }: { threadId: string; to: Array<{ email: string }>; body?: string; fromEmail?: string }) {
    const thread = await this.getThread({ threadId })
    if (thread instanceof Error) return thread
    const last = threadAnchor(thread.parsed.messages)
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
    return this.sendMessage({ to, subject: `Fwd: ${last.subject}`, body: fullBody, fromEmail })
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

function matchesQuery(thread: ThreadListItem, needle: string): boolean {
  const haystack = [thread.subject, thread.from.email, thread.from.name, ...thread.to.map((t) => t.email)].join(' ').toLowerCase()
  return haystack.includes(needle)
}

// zele-domain-mail: the Worker zele deploys to the user's own Cloudflare account.
//
//   email()   stores every routed message in R2 (always on), then forwards it to .zele-forward/<domain>.
//   fetch()   the API of the zele mail gateway, for IMAP and SMTP in mail apps. It answers only after
//             `zele domain imap enable` added the IMAP bindings and a zele-mail.<domain> custom domain.
//
//   gateway ──HTTPS, Basic address:app-password──► fetch() ──► R2 (message bytes)
//                                                        └──► Mailbox Durable Object (UIDs, flags)
//
// Contract: docs/imap-gateway.md. This file owns HTTP, auth and R2 bytes; mailbox.ts owns the index.

import { EmailMessage } from 'cloudflare:email'
import * as errore from 'errore'
import {
  appPasswordKey,
  encodeMailbox,
  hashAppSecret,
  isCloudflareFolder,
  messageKey,
  newStamp,
  parseAppPassword,
  parseObjectKey,
  rawHeaderGetter,
  seenBody,
  seenPrefix,
  unreadFromSize,
  stampPrefix,
  type AppPasswordRecord,
  type CloudflareFolder,
} from '../../zele/src/mail-keys.ts'
import { deliveryNotice, prepareOutgoing, receiveEmail, type FailedRecipient } from './mail.ts'
import type { Mailbox, Scope } from './mailbox.ts'
import { FLAG_SEEN, applyFlags, normalizeFlag } from './mailbox-index.ts'

export { Mailbox } from './mailbox.ts'

/** Cloudflare Email Service limit for one message. */
const MAX_MESSAGE_BYTES = 25 * 1024 * 1024
const MAX_RECIPIENTS = 50
const MAX_UIDS = 5000
/** A move or copy uses up to five R2 calls per message. Free accounts allow 1000 calls to Cloudflare services per request. */
const MAX_MOVE_UIDS = 100
/** R2 deletes up to 1000 keys in one call. */
const MAX_EXPUNGE_UIDS = 1000
/** Messages in one /bodies call. Each is one R2 read; the caller sizes a call to its own memory. */
const MAX_BODIES_UIDS = 100
/** Largest head a /bodies call can ask for: enough for any real header section. */
const MAX_HEAD_BYTES = 256 * 1024
/** Frame length of a uid that no longer exists. */
const MISSING_FRAME = 0xffffffff
const MAX_FLAGS = 32
/** Bytes read from the start of a raw message to build its key index. */
const HEADER_SCAN_BYTES = 64 * 1024
/** A revoked password can still work for this long in a warm isolate. */
const AUTH_CACHE_MS = 60_000
const RETRY_AFTER_SECONDS = 5
const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/
const ADDRESS_PATTERN = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/
/** Cloudflare errors that do not say if the mail was accepted. Every other coded error is a refusal. */
const UNCERTAIN_SEND_CODES = new Set(['E_INTERNAL_SERVER_ERROR'])

type Session = { address: string; scope: Scope; stub: DurableObjectStub<Mailbox> }

/**
 * What a deployed Worker really has. `zele domain imap enable` adds the last three bindings;
 * a receive-only Worker has only the bucket and the version.
 */
type DeployedEnv = Pick<Env, 'MAIL' | 'ZELE_WORKER_VERSION'> & Partial<Pick<Env, 'MAILBOX' | 'RPC_LIMITER' | 'EMAIL'>>

function hasImapBindings(env: DeployedEnv): env is Env {
  return Boolean(env.MAILBOX && env.RPC_LIMITER && env.EMAIL)
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } })
}

function fail(status: number, code: string, message: string, headers: Record<string, string> = {}): Response {
  return json({ error: { code, message } }, status, headers)
}

const bad = (message: string) => fail(400, 'bad_request', message)

function folderOf(value: unknown): CloudflareFolder | null {
  return typeof value === 'string' && isCloudflareFolder(value) ? value : null
}

function natural(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function uidList(value: unknown, max: number): number[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) return null
  return value.every((uid) => natural(uid) !== null && uid > 0) ? [...new Set<number>(value)] : null
}

function flagList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_FLAGS) return null
  return value.every((flag) => typeof flag === 'string') ? value : null
}

// ── Auth ──

type Credentials = { address: string; scope: Scope; secret: string; key: string }

/** Stored hashes of passwords that were checked a moment ago, by R2 key. */
const authCache = new Map<string, { hash: string; until: number }>()

function sameHash(a: string, b: string): boolean {
  const encoder = new TextEncoder()
  const left = encoder.encode(a)
  const right = encoder.encode(b)
  return left.byteLength === right.byteLength && crypto.subtle.timingSafeEqual(left, right)
}

/** The Basic credentials of a request, or null when they cannot be an address and an app password. No I/O. */
function parseCredentials(request: Request): Credentials | null {
  const header = request.headers.get('authorization') ?? ''
  if (!/^basic /i.test(header)) return null
  const binary = errore.try(() => atob(header.slice('basic '.length).trim()))
  if (binary instanceof Error) return null
  const decoded = new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)))
  const colon = decoded.indexOf(':')
  if (colon <= 0) return null
  const address = decoded.slice(0, colon).trim().toLowerCase()
  const password = parseAppPassword(decoded.slice(colon + 1))
  const domain = address.slice(address.lastIndexOf('@') + 1)
  const mailbox = encodeMailbox(address)
  if (!password || mailbox === null || !DOMAIN_PATTERN.test(domain)) return null
  return { address, scope: { domain, mailbox }, secret: password.secret, key: appPasswordKey({ domain, mailbox, id: password.id }) }
}

/**
 * The mailbox of the request's credentials, or the 401 or 429 to answer. The address alone selects the
 * mailbox; the password proves it.
 *
 * The rate limit counts only requests that need an R2 read to check a password: unknown, wrong or not yet
 * cached ones. Every mail app reaches this Worker through the gateway, so they all share its IP; a limit
 * on all requests would let one busy mailbox, or failed logins for this domain, lock out the others.
 */
async function authenticate({ request, env }: { request: Request; env: Env }): Promise<Session | Response> {
  const denied = fail(401, 'unauthorized', 'Wrong address or app password', { 'www-authenticate': 'Basic realm="zele mail"' })
  const credentials = parseCredentials(request)
  // Malformed credentials stop here, before any R2 read.
  if (!credentials) return denied
  const given = await hashAppSecret(credentials.secret)
  const cached = authCache.get(credentials.key)
  const known = cached && cached.until > Date.now() && sameHash(given, cached.hash)
  if (!known) {
    const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
    const { success } = await env.RPC_LIMITER.limit({ key: ip })
    if (!success) return fail(429, 'rate_limited', 'Too many requests', { 'retry-after': String(RETRY_AFTER_SECONDS) })
    const object = await env.MAIL.get(credentials.key)
    const record = object ? await object.json<AppPasswordRecord>().catch(() => null) : null
    if (!record || typeof record.hash !== 'string' || !sameHash(given, record.hash)) return denied
    authCache.set(credentials.key, { hash: record.hash, until: Date.now() + AUTH_CACHE_MS })
  }
  const { address, scope } = credentials
  return { address, scope, stub: env.MAILBOX.get(env.MAILBOX.idFromName(`${scope.domain}/${scope.mailbox}`)) }
}

// ── POST /rpc ──

async function rpc({ request, env, session }: { request: Request; env: Env; session: Session }): Promise<Response> {
  const input: unknown = await request.json().catch(() => null)
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return bad('The body must be a JSON object with an op field')
  const body = input as Record<string, unknown>
  const { scope, stub } = session
  if (body.op === 'folders') {
    const only = body.folder === undefined ? undefined : folderOf(body.folder)
    if (only === null) return fail(404, 'not_found', `Unknown folder ${String(body.folder)}`)
    return json({ address: session.address, folders: await stub.folders({ scope, folder: only }) })
  }

  const folder = folderOf(body.folder)
  if (!folder) return fail(404, 'not_found', `Unknown folder ${String(body.folder)}`)

  if (body.op === 'snapshot') {
    const since = natural(body.since)
    const after = body.after === undefined ? 0 : natural(body.after)
    if (since === null || after === null) return bad('since and after must be non-negative integers')
    return json(await stub.snapshot({ scope, folder, since, after }))
  }

  if (body.op === 'flags') {
    const uids = uidList(body.uids, MAX_UIDS)
    const flags = flagList(body.flags)
    const mode = body.mode
    if (!uids || !flags || (mode !== 'add' && mode !== 'remove' && mode !== 'replace')) return bad(`flags needs uids (1 to ${MAX_UIDS}), mode add|remove|replace and a flags list`)
    // Each Seen write needs an R2 PUT. Bound subrequests per Durable Object invocation.
    const batchSize = mode === 'replace' || flags.some((flag) => normalizeFlag(flag) === FLAG_SEEN) ? 250 : MAX_UIDS
    let updated = await stub.flags({ scope, folder, uids: uids.slice(0, batchSize), mode, flags })
    for (let i = batchSize; i < uids.length; i += batchSize) {
      updated = await stub.flags({ scope, folder, uids: uids.slice(i, i + batchSize), mode, flags })
    }
    return json({ folder: updated })
  }

  if (body.op === 'move') {
    const to = folderOf(body.to)
    const uids = uidList(body.uids, MAX_MOVE_UIDS)
    const copy = body.copy === true
    if (!to) return fail(404, 'not_found', `Unknown folder ${String(body.to)}`)
    if (!uids) return bad(`move needs 1 to ${MAX_MOVE_UIDS} uids per call`)
    if (to === folder && !copy) return bad('A message cannot move to the folder it is in')
    return json(await move({ env, session, folder, to, uids, copy }))
  }

  if (body.op === 'expunge') {
    const uids = body.uids === undefined ? undefined : uidList(body.uids, MAX_EXPUNGE_UIDS)
    if (uids === null) return bad(`expunge takes at most ${MAX_EXPUNGE_UIDS} uids per call`)
    // R2 first: a crash after it leaves index rows without a message, which the next full sync removes.
    const doomed = await stub.locateDeleted({ folder, uids, limit: MAX_EXPUNGE_UIDS })
    if (doomed.length > 0) {
      await env.MAIL.delete(doomed.map((row) => row.key))
      // Keep each cleanup below the R2 subrequest limit, including requests from older gateways.
      const batchSize = 100
      for (let i = 0; i < doomed.length; i += batchSize) {
        const keys = doomed.slice(i, i + batchSize).map((row) => row.key)
        await stub.cleanupMarks({ scope, folder, keys })
      }
    }
    return json({ gone: await stub.remove({ folder, uids: doomed.map((row) => row.uid) }) })
  }

  return bad(`Unknown op ${String(body.op)}`)
}

/**
 * R2 has no rename: a move is copy, delete, then the index change. A crash in between leaves at
 * worst a duplicate, never a loss, and the next full sync indexes what R2 has.
 * A move keeps the stamp (the CLI message ID). A copy gets its own stamp with the same time.
 */
async function move({ env, session, folder, to, uids, copy }: { env: Env; session: Session; folder: CloudflareFolder; to: CloudflareFolder; uids: number[]; copy: boolean }) {
  const { scope, stub } = session
  const items: Array<{ uid: number; item: { stamp: string; key: string; size: number }; flags: string[] }> = []
  for (const row of await stub.locate({ folder, uids })) {
    const parsed = parseObjectKey(row.key)
    const object = parsed ? await env.MAIL.get(row.key) : null
    if (!parsed || !object) continue
    const stamp = copy ? row.stamp.slice(0, row.stamp.indexOf('-') + 1) + crypto.randomUUID().slice(0, 8) : row.stamp
    const key = stampPrefix({ ...scope, folder: to, stamp }) + parsed.index
    // A CLI mark can be newer than the source UID's last snapshot.
    const prefix = seenPrefix(scope)
    const marker = await env.MAIL.head(prefix + row.stamp)
    const unread = unreadFromSize(marker?.size) ?? !row.flags.includes(FLAG_SEEN)
    const flags = applyFlags({ current: row.flags, mode: unread ? 'remove' : 'add', flags: [FLAG_SEEN] })
    if (copy) await env.MAIL.put(prefix + stamp, seenBody(unread))
    if (!copy && !marker && unread) await env.MAIL.put(prefix + stamp, seenBody(true), { onlyIf: { etagDoesNotMatch: '*' } })
    await env.MAIL.put(key, object.body, { httpMetadata: object.httpMetadata, customMetadata: object.customMetadata })
    if (!copy) await env.MAIL.delete(row.key)
    items.push({ uid: row.uid, item: { stamp, key, size: object.size }, flags })
  }
  return stub.transfer({ scope, folder, to, items, copy })
}

// ── Message bytes ──

/** The body of a request, or a 413 when it is larger than one message can be. */
async function readMessage(request: Request): Promise<Uint8Array | Response> {
  const tooLarge = fail(413, 'too_large', `A message can be at most ${MAX_MESSAGE_BYTES} bytes`)
  if (Number(request.headers.get('content-length') ?? 0) > MAX_MESSAGE_BYTES) return tooLarge
  const raw = new Uint8Array(await request.arrayBuffer())
  if (raw.byteLength > MAX_MESSAGE_BYTES) return tooLarge
  if (raw.byteLength === 0) return bad('The message is empty')
  return raw
}

/**
 * Many messages in one response, so a mail app sync costs few Worker requests. A stream of frames in the
 * order of the request: uid (u32), length (u32), then the bytes. See docs/imap-gateway.md.
 */
async function bodies({ request, env, ctx, session }: { request: Request; env: Env; ctx: ExecutionContext; session: Session }): Promise<Response> {
  const input: unknown = await request.json().catch(() => null)
  const body = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {}
  const folder = folderOf(body.folder)
  const uids = uidList(body.uids, MAX_BODIES_UIDS)
  const head = body.head === undefined ? undefined : natural(body.head)
  if (!folder) return fail(404, 'not_found', `Unknown folder ${String(body.folder)}`)
  if (!uids || head === null || head === 0 || (head !== undefined && head > MAX_HEAD_BYTES)) {
    return bad(`bodies needs 1 to ${MAX_BODIES_UIDS} uids and an optional head of 1 to ${MAX_HEAD_BYTES} bytes`)
  }
  const located = new Map((await session.stub.locate({ folder, uids })).map((row) => [row.uid, row]))

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const writer = writable.getWriter()
  const frame = (uid: number, length: number) => {
    const header = new DataView(new ArrayBuffer(8))
    header.setUint32(0, uid)
    header.setUint32(4, length)
    return new Uint8Array(header.buffer)
  }
  const pump = async () => {
    for (const uid of uids) {
      const row = located.get(uid)
      const object = row ? await env.MAIL.get(row.key, head === undefined ? undefined : { range: { offset: 0, length: head } }) : null
      if (!object) {
        await writer.write(frame(uid, MISSING_FRAME))
        continue
      }
      await writer.write(frame(uid, head === undefined ? object.size : Math.min(head, object.size)))
      for await (const chunk of object.body) await writer.write(chunk)
    }
    await writer.close()
  }
  // The response starts now; a failure in the middle ends the stream inside a frame, which the caller treats as an error.
  ctx.waitUntil(pump().catch((cause: unknown) => writer.abort(cause)))
  return new Response(readable, { headers: { 'content-type': 'application/octet-stream' } })
}

async function append({ request, url, env, session, folder }: { request: Request; url: URL; env: Env; session: Session; folder: CloudflareFolder }): Promise<Response> {
  const raw = await readMessage(request)
  if (raw instanceof Response) return raw
  const flags = (url.searchParams.get('flags') ?? '').split(',').filter(Boolean)
  if (flags.length > MAX_FLAGS || flags.some((flag) => normalizeFlag(flag) === null)) return bad('flags must be a comma list of IMAP flags')
  const date = url.searchParams.get('date')
  const time = date === null ? Date.now() : Date.parse(date)
  if (Number.isNaN(time)) return bad('date must be an ISO date')

  const stamp = newStamp(Math.min(time, Date.now()))
  const get = rawHeaderGetter(new TextDecoder().decode(raw.subarray(0, HEADER_SCAN_BYTES)))
  // Sent copies carry our own address as envelope sender, like the copies the CLI files.
  const normalized = flags.flatMap((flag) => normalizeFlag(flag) ?? [])
  const envelope = { mf: folder === 'sent' ? session.address : undefined, unread: !normalized.includes(FLAG_SEEN) }
  const key = messageKey({ ...session.scope, folder, stamp, get, envelope })
  await env.MAIL.put(key, raw, { httpMetadata: { contentType: 'message/rfc822' }, customMetadata: { v: env.ZELE_WORKER_VERSION } })
  return json(await session.stub.add({ folder, item: { stamp, key, size: raw.byteLength }, flags: normalized }))
}

/**
 * Sends a message a mail app submitted. One Cloudflare send per recipient, because the raw-message API takes one.
 * No Sent copy is filed here: mail apps save their own with IMAP APPEND, a second copy would be a duplicate.
 * Never retried, and each (Message-ID, recipient) pair is claimed first, so one message reaches one recipient
 * at most once. See docs/send-safety.md.
 */
async function submit({ request, url, env, ctx, session }: { request: Request; url: URL; env: Env; ctx: ExecutionContext; session: Session }): Promise<Response> {
  const from = (url.searchParams.get('from') ?? '').trim().toLowerCase()
  const recipients = [...new Set(url.searchParams.getAll('to').map((address) => address.trim().toLowerCase()))]
  if (from !== session.address) return fail(403, 'forbidden', `This app password can only send as ${session.address}`)
  if (recipients.length === 0 || recipients.length > MAX_RECIPIENTS || recipients.some((address) => !ADDRESS_PATTERN.test(address))) {
    return bad(`submit needs 1 to ${MAX_RECIPIENTS} valid to addresses`)
  }
  const raw = await readMessage(request)
  if (raw instanceof Response) return raw
  const outgoing = prepareOutgoing({ raw, domain: session.scope.domain })
  if (outgoing instanceof Error) return bad(outgoing.message)
  // Exactly one From mailbox, and it is ours. The display name can be anything.
  if (outgoing.from.length !== 1 || outgoing.from[0] !== session.address) return fail(403, 'forbidden', `The From header must be exactly ${session.address}`)

  // Once claimed, the sends must run to the end and be recorded, also when the gateway connection drops.
  const delivery = deliver({ env, session, from, recipients, outgoing })
  ctx.waitUntil(delivery)
  const { accepted, refused, unknown, fresh } = await delivery

  if (accepted.length > 0) {
    const notes = [
      refused.length > 0 ? `Not sent to: ${refused.map((entry) => entry.address).join(', ')}` : '',
      unknown.length > 0 ? `Delivery unknown for: ${unknown.join(', ')}` : '',
    ].filter(Boolean)
    // Nothing new went out: the mail app repeated a submit that was already done.
    if (fresh === 0 && notes.length === 0) return fail(409, 'duplicate', 'This message was already sent')
    return json({ accepted, rejected: [...refused.map((entry) => entry.address), ...unknown], message: notes.length > 0 ? notes.join('. ') : undefined })
  }
  // Unknown beats refused: when any recipient may have got the mail, never say that it failed for sure.
  if (unknown.length > 0) return fail(502, 'send_uncertain', 'Cloudflare did not confirm the send. The message may or may not have been sent. It is not sent again.')
  return fail(422, 'send_rejected', refused[0]?.reason ?? 'Cloudflare refused the message')
}

type Outgoing = Exclude<ReturnType<typeof prepareOutgoing>, Error>

/**
 * Claims, sends and records one submit. accepted holds recipients that have the mail (from this submit or
 * an earlier one), unknown those whose result is not known (now, or a claim an earlier submit never ended).
 * fresh counts the sends this call made. When only some recipients got the mail, a notice is filed in the inbox.
 */
async function deliver({ env, session, from, recipients, outgoing }: { env: Env; session: Session; from: string; recipients: string[]; outgoing: Outgoing }) {
  const claims = await session.stub.claimSend({ messageId: outgoing.messageId, recipients })
  const accepted = claims.filter((claim) => claim.earlier === 'sent').map((claim) => claim.recipient)
  const unknown = claims.filter((claim) => claim.earlier === 'sending' || claim.earlier === 'uncertain').map((claim) => claim.recipient)
  const refused: FailedRecipient[] = []
  const results: Array<{ recipient: string; outcome: 'sent' | 'uncertain' | 'refused' }> = []
  for (const { recipient } of claims.filter((claim) => claim.earlier === null)) {
    const error = await env.EMAIL.send(new EmailMessage(from, recipient, new Response(outgoing.wire).body!)).then(
      () => null,
      (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))),
    )
    const code = error && 'code' in error ? String(error.code) : ''
    if (!error) {
      accepted.push(recipient)
      results.push({ recipient, outcome: 'sent' })
    } else if (code.startsWith('E_') && !UNCERTAIN_SEND_CODES.has(code)) {
      refused.push({ address: recipient, reason: `${code}: ${error.message}` })
      results.push({ recipient, outcome: 'refused' })
    } else {
      unknown.push(recipient)
      results.push({ recipient, outcome: 'uncertain' })
    }
  }
  // A failure to record leaves the claims as "sending": a later submit then gets "unknown", never a second send.
  await session.stub.settleSend({ messageId: outgoing.messageId, results }).catch((cause: unknown) => console.error('zele-domain-mail settleSend failed', cause))

  const sentNow = results.filter((result) => result.outcome === 'sent').length
  if (accepted.length > 0 && results.some((result) => result.outcome !== 'sent')) {
    // The mail is out for some: the notice must not turn the answer into an error.
    await fileNotice({ env, session, outgoing, accepted, refused, unknown }).catch((cause: unknown) => console.error('zele-domain-mail delivery notice failed', cause))
  }
  return { accepted, refused, unknown, fresh: sentNow }
}

/** Stores the delivery notice as new inbox mail. The next poll of a mail app shows it, unread. */
async function fileNotice({ env, session, outgoing, accepted, refused, unknown }: { env: Env; session: Session; outgoing: Outgoing; accepted: string[]; refused: FailedRecipient[]; unknown: string[] }) {
  const notice = deliveryNotice({ address: session.address, domain: session.scope.domain, subject: outgoing.subject, messageId: outgoing.messageId, accepted, refused, unknown, now: new Date() })
  const key = messageKey({ ...session.scope, folder: 'inbox', stamp: newStamp(), get: (name) => notice.headers[name], envelope: { unread: true, rt: session.address } })
  await env.MAIL.put(key, notice.raw, { httpMetadata: { contentType: 'message/rfc822' }, customMetadata: { v: env.ZELE_WORKER_VERSION } })
}

async function route({ request, env, ctx }: { request: Request; env: DeployedEnv; ctx: ExecutionContext }): Promise<Response> {
  if (!hasImapBindings(env)) return fail(404, 'not_found', 'IMAP access is not enabled')
  const session = await authenticate({ request, env })
  if (session instanceof Response) return session
  const url = new URL(request.url)
  const [, root, rest, ...more] = url.pathname.split('/')
  if (request.method === 'POST' && url.pathname === '/rpc') return rpc({ request, env, session })
  if (request.method === 'POST' && url.pathname === '/bodies') return bodies({ request, env, ctx, session })
  if (request.method === 'POST' && url.pathname === '/submit') return submit({ request, url, env, ctx, session })
  if (request.method === 'PUT' && root === 'append' && more.length === 0) {
    const folder = folderOf(rest)
    if (!folder) return fail(404, 'not_found', `Unknown folder ${String(rest)}`)
    return append({ request, url, env, session, folder })
  }
  return fail(404, 'not_found', 'No such endpoint')
}

export default {
  email: receiveEmail,
  async fetch(request, env, ctx): Promise<Response> {
    const response = await route({ request, env, ctx }).catch((cause: unknown) => {
      console.error('zele-domain-mail request failed', cause)
      return fail(500, 'internal', 'Internal error')
    })
    response.headers.set('x-zele-worker', env.ZELE_WORKER_VERSION)
    return response
  },
} satisfies ExportedHandler<DeployedEnv>

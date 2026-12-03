// zele-domain-mail: the Worker zele deploys to the user's own Cloudflare account.
//
//   email()   stores every routed message in R2 (always on).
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
  stampPrefix,
  type AppPasswordRecord,
  type CloudflareFolder,
} from '../../zele/src/mail-keys.ts'
import { prepareOutgoing, receiveEmail } from './mail.ts'
import type { Mailbox, Scope } from './mailbox.ts'
import { FLAG_SEEN, normalizeFlag } from './mailbox-index.ts'

export { Mailbox } from './mailbox.ts'

/** Cloudflare Email Service limit for one message. */
const MAX_MESSAGE_BYTES = 25 * 1024 * 1024
const MAX_RECIPIENTS = 50
const MAX_UIDS = 5000
/** A move is three R2 calls per message. Free accounts allow 1000 calls to Cloudflare services per request. */
const MAX_MOVE_UIDS = 100
/** R2 deletes up to 1000 keys in one call. */
const MAX_EXPUNGE_UIDS = 1000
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

/** Stored hashes of passwords that were checked a moment ago, by R2 key. */
const authCache = new Map<string, { hash: string; until: number }>()

async function storedHash({ env, key }: { env: Env; key: string }): Promise<string | null> {
  const cached = authCache.get(key)
  if (cached && cached.until > Date.now()) return cached.hash
  authCache.delete(key)
  const object = await env.MAIL.get(key)
  if (!object) return null
  const record = await object.json<AppPasswordRecord>().catch(() => null)
  if (!record || typeof record.hash !== 'string') return null
  authCache.set(key, { hash: record.hash, until: Date.now() + AUTH_CACHE_MS })
  return record.hash
}

function sameHash(a: string, b: string): boolean {
  const encoder = new TextEncoder()
  const left = encoder.encode(a)
  const right = encoder.encode(b)
  return left.byteLength === right.byteLength && crypto.subtle.timingSafeEqual(left, right)
}

/** The mailbox of the Basic credentials, or a 401. The address alone selects the mailbox; the password proves it. */
async function authenticate({ request, env }: { request: Request; env: Env }): Promise<Session | Response> {
  const denied = fail(401, 'unauthorized', 'Wrong address or app password', { 'www-authenticate': 'Basic realm="zele mail"' })
  const header = request.headers.get('authorization') ?? ''
  if (!/^basic /i.test(header)) return denied
  const binary = errore.try(() => atob(header.slice('basic '.length).trim()))
  if (binary instanceof Error) return denied
  const decoded = new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)))
  const colon = decoded.indexOf(':')
  if (colon <= 0) return denied
  const address = decoded.slice(0, colon).trim().toLowerCase()
  const password = parseAppPassword(decoded.slice(colon + 1))
  const domain = address.slice(address.lastIndexOf('@') + 1)
  const mailbox = encodeMailbox(address)
  // Malformed credentials stop here, before any R2 read.
  if (!password || mailbox === null || !DOMAIN_PATTERN.test(domain)) return denied

  const stored = await storedHash({ env, key: appPasswordKey({ domain, mailbox, id: password.id }) })
  if (stored === null || !sameHash(await hashAppSecret(password.secret), stored)) return denied
  const scope = { domain, mailbox }
  return { address, scope, stub: env.MAILBOX.get(env.MAILBOX.idFromName(`${domain}/${mailbox}`)) }
}

// ── POST /rpc ──

async function rpc({ request, env, session }: { request: Request; env: Env; session: Session }): Promise<Response> {
  const input: unknown = await request.json().catch(() => null)
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return bad('The body must be a JSON object with an op field')
  const body = input as Record<string, unknown>
  const { scope, stub } = session
  if (body.op === 'folders') return json({ address: session.address, folders: await stub.folders({ scope }) })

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
    return json({ folder: await stub.flags({ folder, uids, mode, flags }) })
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
    const doomed = (await stub.locate({ folder, uids, deletedOnly: true })).slice(0, MAX_EXPUNGE_UIDS)
    if (doomed.length > 0) await env.MAIL.delete(doomed.map((row) => row.key))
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
    await env.MAIL.put(key, object.body, { httpMetadata: object.httpMetadata, customMetadata: object.customMetadata })
    if (!copy) await env.MAIL.delete(row.key)
    items.push({ uid: row.uid, item: { stamp, key, size: object.size }, flags: row.flags })
  }
  return stub.transfer({ folder, to, items, copy })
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

async function body({ url, env, session }: { url: URL; env: Env; session: Session }): Promise<Response> {
  const key = url.searchParams.get('key') ?? ''
  const { domain, mailbox } = session.scope
  // The key comes from the caller: it must be a message of the mailbox this password opens.
  if (!key.startsWith(`${domain}/${mailbox}/`) || !parseObjectKey(key)) return fail(403, 'forbidden', 'This key is not in your mailbox')
  const object = await env.MAIL.get(key)
  if (!object) return fail(404, 'not_found', 'This message no longer exists')
  return new Response(object.body, { headers: { 'content-type': 'message/rfc822', 'content-length': String(object.size) } })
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
  const envelope = folder === 'sent' ? { mf: session.address } : {}
  const key = messageKey({ ...session.scope, folder, stamp, get, envelope })
  await env.MAIL.put(key, raw, { httpMetadata: { contentType: 'message/rfc822' }, customMetadata: { v: env.ZELE_WORKER_VERSION } })
  return json(await session.stub.add({ folder, item: { stamp, key, size: raw.byteLength }, flags: flags.flatMap((flag) => normalizeFlag(flag) ?? []) }))
}

/**
 * Sends a message a mail app submitted. One Cloudflare send per recipient, because the raw-message API takes one.
 * No Sent copy is filed here: mail apps save their own with IMAP APPEND, a second copy would be a duplicate.
 * Never retried, and the Message-ID is claimed first, so one message is not sent twice. See docs/send-safety.md.
 */
async function submit({ request, url, env, session }: { request: Request; url: URL; env: Env; session: Session }): Promise<Response> {
  const from = (url.searchParams.get('from') ?? '').trim().toLowerCase()
  const recipients = [...new Set(url.searchParams.getAll('to').map((address) => address.trim().toLowerCase()))]
  if (from !== session.address) return fail(403, 'forbidden', `This app password can only send as ${session.address}`)
  if (recipients.length === 0 || recipients.length > MAX_RECIPIENTS || recipients.some((address) => !ADDRESS_PATTERN.test(address))) {
    return bad(`submit needs 1 to ${MAX_RECIPIENTS} valid to addresses`)
  }
  const raw = await readMessage(request)
  if (raw instanceof Response) return raw
  const outgoing = prepareOutgoing({ raw, domain: session.scope.domain })
  // Exactly one From mailbox, and it is ours. The display name can be anything.
  if (outgoing.from.length !== 1 || outgoing.from[0] !== session.address) return fail(403, 'forbidden', `The From header must be exactly ${session.address}`)
  const earlier = await session.stub.claimSend({ messageId: outgoing.messageId })
  if (earlier === 'sent') return fail(409, 'duplicate', 'This message was already sent')
  // sending (another submit holds the claim, or a Worker died while it sent) and uncertain: never say "sent".
  if (earlier !== null) return fail(502, 'send_uncertain', 'An earlier submit of this message has an unknown result. It is not sent again.')

  const accepted: string[] = []
  const refused: Array<{ address: string; reason: string }> = []
  const uncertain: string[] = []
  for (const recipient of recipients) {
    const error = await env.EMAIL.send(new EmailMessage(from, recipient, new Response(outgoing.wire).body!)).then(
      () => null,
      (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))),
    )
    const code = error && 'code' in error ? String(error.code) : ''
    if (!error) accepted.push(recipient)
    else if (code.startsWith('E_') && !UNCERTAIN_SEND_CODES.has(code)) refused.push({ address: recipient, reason: `${code}: ${error.message}` })
    else uncertain.push(recipient)
  }

  if (accepted.length > 0) {
    // The mail is out: a failure to record that must not turn the answer into an error. The claim then
    // stays "sending", and a second submit of this message gets send_uncertain, never a second send.
    await session.stub.settleSend({ messageId: outgoing.messageId, outcome: 'sent' }).catch((cause: unknown) => console.error('zele-domain-mail settleSend failed', cause))
    const notes = [
      refused.length > 0 ? `Not sent to: ${refused.map((entry) => entry.address).join(', ')}` : '',
      uncertain.length > 0 ? `Delivery unknown for: ${uncertain.join(', ')}` : '',
    ].filter(Boolean)
    return json({ accepted, rejected: [...refused.map((entry) => entry.address), ...uncertain], message: notes.length > 0 ? notes.join('. ') : undefined })
  }
  // Unknown beats refused: when any recipient may have got the mail, the claim stays and nothing is sent again.
  if (uncertain.length > 0) {
    await session.stub.settleSend({ messageId: outgoing.messageId, outcome: 'uncertain' })
    return fail(502, 'send_uncertain', 'Cloudflare did not confirm the send. The message may or may not have been sent.')
  }
  await session.stub.settleSend({ messageId: outgoing.messageId, outcome: 'refused' })
  return fail(422, 'send_rejected', refused[0]?.reason ?? 'Cloudflare refused the message')
}

async function route({ request, env }: { request: Request; env: DeployedEnv }): Promise<Response> {
  if (!hasImapBindings(env)) return fail(404, 'not_found', 'IMAP access is not enabled')
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
  const { success } = await env.RPC_LIMITER.limit({ key: ip })
  if (!success) return fail(429, 'rate_limited', 'Too many requests', { 'retry-after': String(RETRY_AFTER_SECONDS) })

  const session = await authenticate({ request, env })
  if (session instanceof Response) return session
  const url = new URL(request.url)
  const [, root, rest, ...more] = url.pathname.split('/')
  if (request.method === 'POST' && url.pathname === '/rpc') return rpc({ request, env, session })
  if (request.method === 'GET' && url.pathname === '/body') return body({ url, env, session })
  if (request.method === 'POST' && url.pathname === '/submit') return submit({ request, url, env, session })
  if (request.method === 'PUT' && root === 'append' && more.length === 0) {
    const folder = folderOf(rest)
    if (!folder) return fail(404, 'not_found', `Unknown folder ${String(rest)}`)
    return append({ request, url, env, session, folder })
  }
  return fail(404, 'not_found', 'No such endpoint')
}

export default {
  email: receiveEmail,
  async fetch(request, env): Promise<Response> {
    const response = await route({ request, env }).catch((cause: unknown) => {
      console.error('zele-domain-mail request failed', cause)
      return fail(500, 'internal', 'Internal error')
    })
    response.headers.set('x-zele-worker', env.ZELE_WORKER_VERSION)
    return response
  },
} satisfies ExportedHandler<DeployedEnv>

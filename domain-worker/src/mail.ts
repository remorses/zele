// Mail handling of the Worker that needs no Cloudflare runtime module, so the zele CLI tests can run it too:
// storing incoming mail in R2, and preparing a submitted message for Cloudflare Email Sending.

import { encodeMailbox, messageKey, newStamp } from '../../zele/src/mail-keys.ts'

type IncomingEmail = { from: string; to: string; headers: { get(name: string): string | null }; raw: ReadableStream<Uint8Array>; setReject(reason: string): void }
type MailBucket = { put(key: string, value: ArrayBuffer, options: { httpMetadata: { contentType: string }; customMetadata: Record<string, string> }): Promise<unknown> }

/** The email() handler: stores every routed message in the mailbox of its envelope recipient. */
export async function receiveEmail(message: IncomingEmail, env: { MAIL: MailBucket; ZELE_WORKER_VERSION: string }): Promise<void> {
  const domain = message.to.slice(message.to.lastIndexOf('@') + 1).toLowerCase()
  const mailbox = encodeMailbox(message.to)
  if (mailbox === null) {
    message.setReject('Mailbox name too long')
    return
  }
  const key = messageKey({ domain, mailbox, folder: 'inbox', stamp: newStamp(), get: (name) => message.headers.get(name), envelope: { rt: message.to, mf: message.from } })
  const raw = await new Response(message.raw).arrayBuffer()
  await env.MAIL.put(key, raw, { httpMetadata: { contentType: 'message/rfc822' }, customMetadata: { v: env.ZELE_WORKER_VERSION } })
}

/**
 * Headers Cloudflare Email Sending accepts in a raw message. It refuses the whole message for any other
 * header that does not start with X- (for example Thunderbird's User-Agent), so those are removed.
 * https://developers.cloudflare.com/email-service/reference/headers/
 */
const SENDABLE_HEADERS = new Set([
  'from', 'to', 'cc', 'subject', 'date', 'message-id', 'reply-to', 'mime-version',
  'content-type', 'content-transfer-encoding', 'content-disposition', 'content-id', 'content-description', 'content-language',
  'in-reply-to', 'references', 'thread-index', 'thread-topic',
  'list-unsubscribe', 'list-unsubscribe-post', 'list-id', 'list-archive', 'list-help', 'list-owner', 'list-post', 'list-subscribe', 'precedence',
  'auto-submitted', 'keywords', 'comments', 'importance', 'priority', 'sensitivity', 'organization',
  'require-recipient-valid-since', 'expires', 'reply-by', 'archived-at',
])

const CR = 13
const LF = 10
const SPACE = 32
const TAB = 9

type HeaderField = { name: string; bytes: Uint8Array }

/** Splits a raw message into header fields (folded lines stay with their field) and the rest, bytes untouched. */
function splitHeaders(raw: Uint8Array): { fields: HeaderField[]; rest: Uint8Array } {
  const fields: Array<{ start: number; end: number }> = []
  let lineStart = 0
  while (lineStart < raw.length) {
    const newline = raw.indexOf(LF, lineStart)
    const lineEnd = newline === -1 ? raw.length : newline + 1
    const blank = raw[lineStart] === LF || (raw[lineStart] === CR && raw[lineStart + 1] === LF)
    if (blank) break
    const folded = raw[lineStart] === SPACE || raw[lineStart] === TAB
    const last = fields.at(-1)
    if (folded && last) last.end = lineEnd
    else fields.push({ start: lineStart, end: lineEnd })
    lineStart = lineEnd
  }
  const decoder = new TextDecoder()
  return {
    fields: fields.map(({ start, end }) => {
      const bytes = raw.subarray(start, end)
      const colon = bytes.indexOf(58)
      return { name: decoder.decode(bytes.subarray(0, colon === -1 ? 0 : colon)).trim().toLowerCase(), bytes }
    }),
    rest: raw.subarray(lineStart),
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function fieldValue(field: HeaderField | undefined): string {
  if (!field) return ''
  const text = new TextDecoder().decode(field.bytes)
  return text.slice(text.indexOf(':') + 1).replace(/\r?\n[ \t]+/g, ' ').trim()
}

/**
 * The addresses of an address header value, lowercased: "Ada <ada@x.org>, bob@y.org" gives both.
 * Quoted display names and comments are dropped first, so an address inside them does not count.
 */
export function headerAddresses(value: string): string[] {
  const bare = value.replace(/"(?:[^"\\]|\\.)*"/g, '').replace(/\([^()]*\)/g, '')
  return bare
    .split(',')
    .map((part) => (/<([^<>]*)>/.exec(part)?.[1] ?? part).trim().toLowerCase())
    .filter(Boolean)
}

/**
 * A submitted message, ready for Cloudflare Email Sending: Bcc and headers Cloudflare refuses are removed,
 * and a Message-ID is added when the mail app sent none (Cloudflare requires one). The body is not touched.
 * from: the addresses of every From field, for the sender check.
 */
export function prepareOutgoing({ raw, domain }: { raw: Uint8Array; domain: string }): { wire: Uint8Array; messageId: string; from: string[] } {
  const { fields, rest } = splitHeaders(raw)
  const existingId = fieldValue(fields.find((field) => field.name === 'message-id'))
  const messageId = existingId || `<${crypto.randomUUID()}@${domain}>`
  const added = existingId ? [] : [new TextEncoder().encode(`Message-ID: ${messageId}\r\n`)]
  const kept = fields.filter((field) => SENDABLE_HEADERS.has(field.name) || field.name.startsWith('x-')).map((field) => field.bytes)
  const from = fields.filter((field) => field.name === 'from').flatMap((field) => headerAddresses(fieldValue(field)))
  return { wire: concat([...added, ...kept, rest]), messageId, from }
}

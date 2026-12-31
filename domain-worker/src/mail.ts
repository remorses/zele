// Mail handling of the Worker that needs no Cloudflare runtime module, so the zele CLI tests can run it too:
// storing incoming mail in R2, and preparing a submitted message for Cloudflare Email Sending.

import { encodeMailbox, forwardKey, messageKey, newStamp, parseForwardRecord } from '../../zele/src/mail-keys.ts'

type IncomingEmail = {
  from: string
  to: string
  headers: { get(name: string): string | null }
  raw: ReadableStream<Uint8Array>
  setReject(reason: string): void
  forward(rcptTo: string): Promise<unknown>
}
type MailBucket = {
  put(key: string, value: ArrayBuffer, options: { httpMetadata: { contentType: string }; customMetadata: Record<string, string> }): Promise<unknown>
  get(key: string): Promise<{ text(): Promise<string> } | null>
}

/**
 * The email() handler: stores every routed message in the mailbox of its envelope recipient,
 * then forwards it to the domain's forward addresses (`zele domain setup --forward`).
 * Storing comes first and is the only step that may throw: a throw makes the sender retry,
 * so a failed forward is only logged, or the stored copy and the other forwards would repeat.
 */
export async function receiveEmail(message: IncomingEmail, env: { MAIL: MailBucket; ZELE_WORKER_VERSION: string }): Promise<void> {
  const domain = message.to.slice(message.to.lastIndexOf('@') + 1).toLowerCase()
  const mailbox = encodeMailbox(message.to)
  if (mailbox === null) {
    message.setReject('Mailbox name too long')
    return
  }
  const key = messageKey({ domain, mailbox, folder: 'inbox', stamp: newStamp(), get: (name) => message.headers.get(name), envelope: { unread: true, rt: message.to, mf: message.from } })
  const raw = await new Response(message.raw).arrayBuffer()
  await env.MAIL.put(key, raw, { httpMetadata: { contentType: 'message/rfc822' }, customMetadata: { v: env.ZELE_WORKER_VERSION } })

  const addresses = await env.MAIL.get(forwardKey(domain))
    .then(async (record) => (record ? parseForwardRecord({ domain, text: await record.text() }) : []))
    .catch((cause: unknown) => new Error('forward list read failed', { cause }))
  if (addresses instanceof Error) {
    console.error(`${addresses.message} for ${message.to}; the mail is stored but not forwarded`, addresses.cause)
    return
  }
  // Cloudflare forwards only to verified Email Routing destination addresses; other ones fail here.
  const results = await Promise.allSettled(addresses.map((to) => message.forward(to)))
  results.forEach((result, i) => {
    if (result.status === 'rejected') console.error(`forward of mail for ${message.to} to ${addresses[i]} failed`, result.reason)
  })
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
const COLON = 58

type HeaderField = { name: string; bytes: Uint8Array }

/** Printable ASCII without the colon: what RFC 5322 allows in a header field name. */
const HEADER_NAME_PATTERN = /^[\x21-\x39\x3b-\x7e]+$/

/**
 * Splits a raw message into header fields (folded lines stay with their field) and the rest, bytes untouched.
 * An Error for a header section that mail servers can read in different ways: a bare CR or bare LF (some
 * parsers end the line there, so a From line can hide from this check), a line with no field name, or a
 * name with bytes outside printable ASCII.
 */
function splitHeaders(raw: Uint8Array): { fields: HeaderField[]; rest: Uint8Array } | Error {
  const decoder = new TextDecoder()
  const fields: HeaderField[] = []
  let lineStart = 0
  while (lineStart < raw.length) {
    const newline = raw.indexOf(LF, lineStart)
    const lineEnd = newline === -1 ? raw.length : newline + 1
    const line = raw.subarray(lineStart, lineEnd)
    const hasCrLf = line.length >= 2 && line[line.length - 2] === CR && line[line.length - 1] === LF
    const content = hasCrLf ? line.subarray(0, line.length - 2) : line
    if (newline !== -1 && !hasCrLf) return new Error('The message has a line that ends with LF only. Lines must end with CRLF.')
    if (content.includes(CR)) return new Error('The message has a CR that is not part of a line end.')
    if (content.length === 0) break
    const folded = content[0] === SPACE || content[0] === TAB
    const last = fields.at(-1)
    if (folded && last) {
      last.bytes = raw.subarray(last.bytes.byteOffset - raw.byteOffset, lineEnd)
    } else {
      const colon = content.indexOf(COLON)
      const name = colon <= 0 ? '' : decoder.decode(content.subarray(0, colon)).replace(/[ \t]+$/, '')
      if (!HEADER_NAME_PATTERN.test(name)) return new Error('The message has a header line without a valid field name.')
      fields.push({ name: name.toLowerCase(), bytes: line })
    }
    lineStart = lineEnd
  }
  return { fields, rest: raw.subarray(lineStart) }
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
 * from: the addresses of every From field, for the sender check. An Error for a malformed header section.
 */
export function prepareOutgoing({ raw, domain }: { raw: Uint8Array; domain: string }): { wire: Uint8Array; messageId: string; from: string[]; subject: string } | Error {
  const split = splitHeaders(raw)
  if (split instanceof Error) return split
  const { fields, rest } = split
  const existingId = fieldValue(fields.find((field) => field.name === 'message-id'))
  const messageId = existingId || `<${crypto.randomUUID()}@${domain}>`
  const added = existingId ? [] : [new TextEncoder().encode(`Message-ID: ${messageId}\r\n`)]
  const kept = fields.filter((field) => SENDABLE_HEADERS.has(field.name) || field.name.startsWith('x-')).map((field) => field.bytes)
  const from = fields.filter((field) => field.name === 'from').flatMap((field) => headerAddresses(fieldValue(field)))
  return { wire: concat([...added, ...kept, rest]), messageId, from, subject: fieldValue(fields.find((field) => field.name === 'subject')) }
}

export type FailedRecipient = { address: string; reason: string }

/**
 * The mail the Worker files in the sender's inbox when a submit reached only some recipients.
 * SMTP has one answer for the whole message and mail apps do not show the text of a 250, so
 * without this notice the sender would believe that everybody got the mail.
 */
export function deliveryNotice({ address, domain, subject, messageId, accepted, refused, unknown, now }: {
  address: string
  domain: string
  subject: string
  messageId: string
  accepted: string[]
  refused: FailedRecipient[]
  unknown: string[]
  now: Date
}): { raw: Uint8Array; headers: Record<string, string> } {
  const headers: Record<string, string> = {
    from: `Mail Delivery <mailer-daemon@${domain}>`,
    to: address,
    subject: `Not delivered to everyone: ${subject || '(no subject)'}`,
    date: now.toUTCString().replace('GMT', '+0000'),
    'message-id': `<notice-${crypto.randomUUID()}@${domain}>`,
    'in-reply-to': messageId,
    references: messageId,
    'auto-submitted': 'auto-replied',
    'mime-version': '1.0',
    'content-type': 'text/plain; charset=utf-8',
    'content-transfer-encoding': '8bit',
  }
  const lines = [
    `Your message "${subject || '(no subject)'}" did not reach every recipient.`,
    '',
    `Sent to: ${accepted.join(', ')}`,
    ...(refused.length > 0 ? ['', 'NOT sent to:', ...refused.map((entry) => `  ${entry.address}: ${entry.reason}`)] : []),
    ...(unknown.length > 0 ? ['', 'Result unknown (the mail may or may not have arrived):', ...unknown.map((entry) => `  ${entry}`)] : []),
    '',
    'The message is not sent again to these addresses. To try again, write a new message to them.',
    'This notice was created by your zele-domain-mail Worker.',
  ]
  const head = Object.entries(headers).map(([name, value]) => `${name.replace(/(^|-)[a-z]/g, (letter) => letter.toUpperCase())}: ${value.replace(/[\r\n]+/g, ' ')}`)
  return { raw: new TextEncoder().encode([...head, '', ...lines, ''].join('\r\n')), headers }
}

// Pure helpers for custom-domain mail keys, shared by the CLI and the zele-domain-mail Worker
// (domain-worker/ bundles this file), so both write and read identical R2 keys.
//
//   <domain>/<mailbox>/<folder>/<stamp>.<index>      one raw message (.eml)
//   <domain>/<mailbox>/.seen/<stamp>                explicit read state, independent of folder
//   .zele-auth/<domain>/<mailbox>/<id>               one app password hash (IMAP/SMTP gateway)
//   .zele-forward/<domain>                           addresses that also get every received mail
//
// No Node, Cloudflare or network imports here: this file runs in Node, Bun and workerd.

import * as errore from 'errore'

/** Stamps count down from this, so a lexicographic R2 list returns the newest mail first. */
const MAX_STAMP_MS = 9_999_999_999_999
const STAMP_DIGITS = 13
/** 13 reversed-time digits, then 8 random hex digits. Assigned once; moves between folders keep it. */
const STAMP_PATTERN = /^\d{13}-[0-9a-f]{8}$/
/** Output of encodeMailbox: lowercase atext kept, every other byte as %XX. Never contains / or :. */
const MAILBOX_PATTERN = /^(?:[a-z0-9._+-]|%[0-9A-F]{2})+$/

/**
 * Path segment of a mailbox: the lowercased local part of an address, with every byte
 * outside [a-z0-9._+-] written as %XX, so any local part is one safe key segment.
 * Null when there is no local part or it encodes to more than 192 chars (RFC 5321 allows 64 octets).
 */
export function encodeMailbox(address: string): string | null {
  const MAX_MAILBOX_CHARS = 192
  const at = address.lastIndexOf('@')
  if (at <= 0) return null
  let encoded = ''
  for (const byte of new TextEncoder().encode(address.slice(0, at).toLowerCase())) {
    const char = String.fromCharCode(byte)
    encoded += /[a-z0-9._+-]/.test(char) ? char : '%' + byte.toString(16).toUpperCase().padStart(2, '0')
  }
  return encoded.length <= MAX_MAILBOX_CHARS ? encoded : null
}

/** Local part of an encoded mailbox. Null for segments encodeMailbox never writes. */
export function decodeMailbox(encoded: string): string | null {
  if (!MAILBOX_PATTERN.test(encoded)) return null
  const local = errore.try(() => decodeURIComponent(encoded))
  return local instanceof Error ? null : local
}

/**
 * List fields of a message, kept in its R2 key: <domain>/<folder>/<stamp>.<index>.
 * The REST API cannot write custom metadata, so the key is the only index that both
 * the Worker and the CLI can write, and that survives moves between folders.
 * Header values (f, t, c, s, r) are raw and untrusted (RFC 2047 words stay encoded).
 * Envelope values come from Cloudflare or from zele itself, never from headers:
 * rt is the SMTP RCPT TO of received mail (the address on our domain that got it; the
 * key's mailbox segment is derived from it), mf the SMTP MAIL FROM (received: the sender's
 * bounce address, unauthenticated; Sent copies: our From address). Sent copies never have rt.
 */
export type KeyIndex = { u?: 1; f?: string; t?: string; c?: string; s?: string; r?: string; m?: 1; rt?: string; mf?: string }
export type KeyEnvelope = { unread?: boolean; rt?: string; mf?: string }
const INDEX_TEXT_FIELDS = ['f', 't', 'c', 's', 'r', 'rt', 'mf'] as const

/**
 * Builds the key index from header lookups and envelope addresses, at most maxChars long.
 * Header fields are cut until the base64url text fits. Envelope addresses are never cut,
 * only dropped (mf first) when even the header-free index does not fit.
 */
export function encodeKeyIndex({ get, envelope, maxChars }: { get: (name: string) => string | null | undefined; envelope: KeyEnvelope; maxChars: number }): string {
  const MAX_FIELD_CHARS = 200
  const MAX_ADDRESS_CHARS = 254
  const clean = (name: string) => (get(name) ?? '').replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, MAX_FIELD_CHARS)
  const address = (value: string | undefined) => (value && value.length <= MAX_ADDRESS_CHARS && !/[\s\u0000-\u001f\u007f]/.test(value) ? value : '')
  const index: Record<string, string | number> = { rt: address(envelope.rt), mf: address(envelope.mf), f: clean('from'), t: clean('to'), c: clean('cc'), s: clean('subject'), r: clean('in-reply-to') }
  if (envelope.unread) index.u = 1
  if (/multipart\/mixed/i.test(get('content-type') ?? '')) index.m = 1
  const encode = () => {
    const json = JSON.stringify(Object.fromEntries(Object.entries(index).filter(([, value]) => value !== '')))
    let binary = ''
    for (const byte of new TextEncoder().encode(json)) binary += String.fromCharCode(byte)
    return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
  }
  let encoded = encode()
  for (const field of ['c', 't', 's', 'r', 'f']) {
    // Each pass removes at least 5 chars, so the loop ends even when JSON escapes make the estimate low.
    while (encoded.length > maxChars && String(index[field] ?? '') !== '') {
      const value = String(index[field])
      index[field] = value.slice(0, Math.max(0, value.length - Math.ceil((encoded.length - maxChars) * 0.75) - 4))
      encoded = encode()
    }
  }
  for (const field of ['mf', 'rt']) {
    if (encoded.length <= maxChars) break
    index[field] = ''
    encoded = encode()
  }
  return encoded
}

/**
 * Full R2 key <domain>/<mailbox>/<folder>/<stamp>.<index>. The index budget assumes the
 * longest folder name, so moving the key to any folder keeps it under R2's 1024 bytes.
 */
export function messageKey({ domain, mailbox, folder, stamp, get, envelope }: {
  domain: string
  mailbox: string
  folder: string
  stamp: string
  get: (name: string) => string | null | undefined
  envelope: KeyEnvelope
}): string {
  const MAX_KEY_BYTES = 1024
  const longest = domain + '/' + mailbox + '/archive/' + stamp + '.'
  const maxChars = MAX_KEY_BYTES - new TextEncoder().encode(longest).length
  return domain + '/' + mailbox + '/' + folder + '/' + stamp + '.' + encodeKeyIndex({ get, envelope, maxChars })
}

/** Invalid base64, JSON or field types decode to empty fields: a bad index never breaks a listing. */
export function decodeKeyIndex(encoded: string): KeyIndex {
  if (!/^[A-Za-z0-9_-]*$/.test(encoded)) return {}
  const parsed = errore.try(() => {
    const binary = atob(encoded.replaceAll('-', '+').replaceAll('_', '/'))
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))))
  })
  if (parsed instanceof Error || typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  const index: KeyIndex = {}
  for (const [name, value] of Object.entries(parsed)) {
    const field = INDEX_TEXT_FIELDS.find((f) => f === name)
    if (field && typeof value === 'string' && value !== '') index[field] = value
    if (name === 'u' && value === 1) index.u = 1
    if (name === 'm' && value === 1) index.m = 1
  }
  return index
}

/** A single PUT replaces the flag. Different lengths let both R2 list APIs read it without a GET. */
export function seenPrefix({ domain, mailbox }: { domain: string; mailbox: string }) {
  return `${domain}/${mailbox}/.seen/`
}

export function seenBody(unread: boolean) {
  return unread ? 'unread' : 'read'
}

export function unreadFromSize(size: number | undefined) {
  if (size === seenBody(true).length) return true
  if (size === seenBody(false).length) return false
  return undefined
}

/** drafts is written only by mail apps through the gateway (IMAP APPEND). */
export const CLOUDFLARE_FOLDERS = ['inbox', 'sent', 'drafts', 'archive', 'trash'] as const
export type CloudflareFolder = (typeof CLOUDFLARE_FOLDERS)[number]

/** Newer mail gets a smaller stamp, because R2 lists keys in ascending order. */
export function newStamp(now = Date.now()): string {
  return `${String(MAX_STAMP_MS - now).padStart(STAMP_DIGITS, '0')}-${crypto.randomUUID().slice(0, 8)}`
}

export function stampTime(stamp: string): Date {
  return new Date(MAX_STAMP_MS - Number(stamp.slice(0, STAMP_DIGITS)))
}

/** Prefix of one mailbox folder: <domain>/<mailbox>/<folder>/. */
export function folderPrefix({ domain, mailbox, folder }: { domain: string; mailbox: string; folder: CloudflareFolder }): string {
  return `${domain}/${mailbox}/${folder}/`
}

/** Key prefix of one message. The full key adds "<index>". */
export function stampPrefix({ domain, mailbox, folder, stamp }: { domain: string; mailbox: string; folder: CloudflareFolder; stamp: string }): string {
  return `${folderPrefix({ domain, mailbox, folder })}${stamp}.`
}

export function isStamp(value: string): boolean {
  return STAMP_PATTERN.test(value)
}

export type MessageLocation = { mailbox: string; folder: CloudflareFolder; stamp: string }

/** Splits <domain>/<mailbox>/<folder>/<stamp>.<index>. Null for objects zele did not write. */
export function parseObjectKey(key: string): (MessageLocation & { index: string }) | null {
  const [, mailbox = '', folder = '', name = '', ...rest] = key.split('/')
  if (rest.length > 0 || decodeMailbox(mailbox) === null || !isCloudflareFolder(folder)) return null
  const dot = name.indexOf('.')
  if (dot === -1) return null
  const stamp = name.slice(0, dot)
  if (!isStamp(stamp)) return null
  return { mailbox, folder, stamp, index: name.slice(dot + 1) }
}

/**
 * Message IDs are "<mailbox>:<folder>:<stamp>". Mailbox and stamp never change; the folder is
 * where the message was when listed, so lookups try it first and then the other folders.
 */
export function formatThreadId({ mailbox, folder, stamp }: MessageLocation): string {
  return `${mailbox}:${folder}:${stamp}`
}

export function parseThreadId(id: string): MessageLocation | null {
  const parts = id.split(':')
  if (parts.length !== 3) return null
  const [mailbox = '', folder = '', stamp = ''] = parts
  if (decodeMailbox(mailbox) === null || !isCloudflareFolder(folder) || !isStamp(stamp)) return null
  return { mailbox, folder, stamp }
}

export function isCloudflareFolder(value: string): value is CloudflareFolder {
  return CLOUDFLARE_FOLDERS.some((folder) => folder === value)
}

/** Header lookup over the header section of a raw message, with folded lines joined. */
export function rawHeaderGetter(raw: string): (name: string) => string | undefined {
  const end = raw.search(/\r?\n\r?\n/)
  const head = end === -1 ? raw : raw.slice(0, end)
  const lines = head.split(/\r?\n/).reduce<string[]>((acc, line) => {
    if (/^[ \t]/.test(line) && acc.length > 0) acc[acc.length - 1] += ' ' + line.trim()
    else acc.push(line)
    return acc
  }, [])
  return (name) => {
    const line = lines.find((l) => l.slice(0, l.indexOf(':')).trim().toLowerCase() === name)
    return line?.slice(line.indexOf(':') + 1).trim()
  }
}

// ---------------------------------------------------------------------------
// Forwarding: the Worker stores received mail, then forwards it to these addresses
// ---------------------------------------------------------------------------

const FORWARD_PREFIX = '.zele-forward/'
export const MAX_FORWARD_ADDRESSES = 10
const FORWARD_ADDRESS_PATTERN = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/

/** Stored in R2 at forwardKey(). Written by the CLI, read by the Worker on every received mail. */
export type ForwardRecord = { v: 1; to: string[] }

export function forwardKey(domain: string): string {
  return FORWARD_PREFIX + domain
}

/**
 * Forward addresses, lowercased and deduplicated. An address on the domain itself is refused:
 * it would route back to the Worker and loop.
 */
export function normalizeForwardAddresses({ domain, addresses }: { domain: string; addresses: string[] }): string[] | Error {
  const unique = [...new Set(addresses.flatMap((a) => a.split(',')).map((a) => a.trim().toLowerCase()).filter(Boolean))]
  const invalid = unique.find((a) => !FORWARD_ADDRESS_PATTERN.test(a))
  if (invalid) return new Error(`"${invalid}" is not an email address`)
  const looping = unique.find((a) => a.endsWith(`@${domain}`))
  if (looping) return new Error(`${looping} is on ${domain}: forwarding to it would loop. Forward to an address on another domain.`)
  if (unique.length > MAX_FORWARD_ADDRESSES) return new Error(`At most ${MAX_FORWARD_ADDRESSES} forward addresses`)
  return unique
}

/** Addresses of a stored record. A malformed record forwards to nobody, never breaks receiving. */
export function parseForwardRecord({ domain, text }: { domain: string; text: string }): string[] {
  const parsed = errore.try(() => JSON.parse(text) as { v?: unknown; to?: unknown })
  if (parsed instanceof Error || parsed?.v !== 1 || !Array.isArray(parsed.to)) return []
  const to: unknown[] = parsed.to
  if (!to.every((a): a is string => typeof a === 'string')) return []
  const addresses = normalizeForwardAddresses({ domain, addresses: to })
  return addresses instanceof Error ? [] : addresses
}

// ---------------------------------------------------------------------------
// App passwords for the IMAP/SMTP gateway. See docs/imap-gateway.md
// ---------------------------------------------------------------------------

export const APP_PASSWORD_PREFIX = '.zele-auth/'
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'
const APP_PASSWORD_ID_CHARS = 8
const APP_PASSWORD_SECRET_CHARS = 24
const APP_PASSWORD_GROUP_CHARS = 4
const APP_PASSWORD_PATTERN = /^[a-z2-7]{32}$/

/** Stored in R2 at appPasswordKey(). Only the hash of the secret is kept. */
export type AppPasswordRecord = { v: 1; hash: string; name: string; createdAt: string }

/** Prefix of the app passwords of a domain, or of one mailbox of it. */
export function appPasswordPrefix({ domain, mailbox }: { domain: string; mailbox?: string }): string {
  return APP_PASSWORD_PREFIX + domain + '/' + (mailbox === undefined ? '' : mailbox + '/')
}

export function appPasswordKey({ domain, mailbox, id }: { domain: string; mailbox: string; id: string }): string {
  return appPasswordPrefix({ domain, mailbox }) + id
}

/** Splits .zele-auth/<domain>/<mailbox>/<id>. Null for other keys. */
export function parseAppPasswordKey(key: string): { domain: string; mailbox: string; id: string } | null {
  if (!key.startsWith(APP_PASSWORD_PREFIX)) return null
  const [domain = '', mailbox = '', id = '', ...rest] = key.slice(APP_PASSWORD_PREFIX.length).split('/')
  if (rest.length > 0 || !domain || decodeMailbox(mailbox) === null || !/^[a-z2-7]{8}$/.test(id)) return null
  return { domain, mailbox, id }
}

/** The id and secret of a typed password. Dashes, spaces and case are ignored. Null when malformed. */
export function parseAppPassword(text: string): { id: string; secret: string } | null {
  const compact = text.replace(/[\s-]/g, '').toLowerCase()
  if (!APP_PASSWORD_PATTERN.test(compact)) return null
  return { id: compact.slice(0, APP_PASSWORD_ID_CHARS), secret: compact.slice(APP_PASSWORD_ID_CHARS) }
}

/** A new random password: 8 id chars and 24 secret chars (120 bits). password is the form to show, in groups of 4. */
export function generateAppPassword(): { id: string; secret: string; password: string } {
  const bytes = crypto.getRandomValues(new Uint8Array(APP_PASSWORD_ID_CHARS + APP_PASSWORD_SECRET_CHARS))
  // 256 is a multiple of 32, so the low 5 bits of a random byte are a uniform base32 char.
  const compact = Array.from(bytes, (byte) => BASE32_ALPHABET[byte & 31]).join('')
  const groups = compact.match(new RegExp(`.{${APP_PASSWORD_GROUP_CHARS}}`, 'g')) ?? []
  return { id: compact.slice(0, APP_PASSWORD_ID_CHARS), secret: compact.slice(APP_PASSWORD_ID_CHARS), password: groups.join('-') }
}

/** SHA-256 hex of the secret. The secret has 120 random bits, so a fast hash is enough. */
export async function hashAppSecret(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

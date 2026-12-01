// Bring your own Cloudflare: zele mail on a custom domain, hosted in the user's own account.
//
//   zele CLI ──OAuth PKCE──► dash.cloudflare.com/oauth2 (public client, no secret)
//            ──Bearer─────► api.cloudflare.com (cloudflare SDK)
//                             zones · email/sending · email/routing · r2 · workers/scripts
//
//   sender MTA ─► Email Routing ─► zele-domain-mail Worker ─► R2 <domain>/<mailbox>/inbox/<stamp>.<index>
//   zele mail send ─► email/sending/send_raw ─► recipient, copy ─► R2 <domain>/<mailbox>/sent/<stamp>.<index>
//
// <mailbox> is the encoded local part of the SMTP RCPT TO (received) or of the selected
// address (Sent copies), so listing one address reads only its own prefix.
//
// Setup is idempotent: it finds existing resources by fixed names plus an ownership
// marker (the ZELE_WORKER_VERSION binding, the .zele object), so running it again on
// another machine or after a zele update only changes what is missing or outdated.
// Mail never lives locally: the R2 bucket is the mailbox, sqlite only keeps tokens.

import dns from 'node:dns'
import type Cloudflare from 'cloudflare'
import * as errore from 'errore'
import {
  ApiError,
  CloudflareApiError,
  CloudflareAuthError,
  CloudflareConflictError,
  DomainNotActiveError,
  DomainNotOnCloudflareError,
  MailProviderMxError,
  WorkerNewerError,
} from './api-utils.js'
import { createPkce, waitForOAuthCode, type BrowserAuthOptions, type LoopbackRedirect } from './oauth-callback-server.js'

// ---------------------------------------------------------------------------
// Names and versions
// ---------------------------------------------------------------------------

/** One Worker and one bucket per Cloudflare account, shared by all zele domains in it. */
export const WORKER_NAME = 'zele-domain-mail'
export const BUCKET_NAME = 'zele-domain-mail'
/** Written to the bucket on creation. A same-named bucket without it is not ours. */
const BUCKET_MARKER_KEY = '.zele'
/** Bump only when WORKER_JS changes. Setup redeploys older Workers and refuses to downgrade newer ones. */
export const WORKER_VERSION = 4
const WORKER_VERSION_BINDING = 'ZELE_WORKER_VERSION'
const WORKER_COMPATIBILITY_DATE = '2026-11-01'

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
 * Self-contained: WORKER_JS embeds its source.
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
export type KeyIndex = { f?: string; t?: string; c?: string; s?: string; r?: string; m?: 1; rt?: string; mf?: string }
export type KeyEnvelope = { rt?: string; mf?: string }
const INDEX_TEXT_FIELDS = ['f', 't', 'c', 's', 'r', 'rt', 'mf'] as const

/**
 * Builds the key index from header lookups and envelope addresses, at most maxChars long.
 * Header fields are cut until the base64url text fits. Envelope addresses are never cut,
 * only dropped (mf first) when even the header-free index does not fit.
 * Self-contained: WORKER_JS embeds its source.
 */
export function encodeKeyIndex({ get, envelope, maxChars }: { get: (name: string) => string | null | undefined; envelope: KeyEnvelope; maxChars: number }): string {
  const MAX_FIELD_CHARS = 200
  const MAX_ADDRESS_CHARS = 254
  const clean = (name: string) => (get(name) ?? '').replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, MAX_FIELD_CHARS)
  const address = (value: string | undefined) => (value && value.length <= MAX_ADDRESS_CHARS && !/[\s\u0000-\u001f\u007f]/.test(value) ? value : '')
  const index: Record<string, string | number> = { rt: address(envelope.rt), mf: address(envelope.mf), f: clean('from'), t: clean('to'), c: clean('cc'), s: clean('subject'), r: clean('in-reply-to') }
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
 * Self-contained: WORKER_JS embeds its source.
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
  const parsed = errore.try(() => JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')))
  if (parsed instanceof Error || typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  const index: KeyIndex = {}
  for (const [name, value] of Object.entries(parsed)) {
    const field = INDEX_TEXT_FIELDS.find((f) => f === name)
    if (field && typeof value === 'string' && value !== '') index[field] = value
    if (name === 'm' && value === 1) index.m = 1
  }
  return index
}

// The Worker has only an email() handler: no fetch handler, no workers.dev URL, no secret.
// It reuses the key functions' source, so the Worker and the CLI write the same keys.
export const WORKER_JS = `// zele-domain-mail: stores every routed email in R2. Managed by zele, see: zele domain status
const MAX_STAMP_MS = 9999999999999
${encodeMailbox.toString()}
${encodeKeyIndex.toString()}
${messageKey.toString()}

export default {
  async email(message, env) {
    const domain = message.to.slice(message.to.lastIndexOf('@') + 1).toLowerCase()
    const mailbox = encodeMailbox(message.to)
    if (mailbox === null) {
      message.setReject('Mailbox name too long')
      return
    }
    const stamp = String(MAX_STAMP_MS - Date.now()).padStart(13, '0') + '-' + crypto.randomUUID().slice(0, 8)
    const get = (name) => message.headers.get(name)
    const key = messageKey({ domain, mailbox, folder: 'inbox', stamp, get, envelope: { rt: message.to, mf: message.from } })
    const raw = await new Response(message.raw).arrayBuffer()
    await env.MAIL.put(key, raw, {
      httpMetadata: { contentType: 'message/rfc822' },
      customMetadata: { v: env.ZELE_WORKER_VERSION },
    })
  },
}
`

// ---------------------------------------------------------------------------
// OAuth (PKCE public client registered in zele's Cloudflare account)
// ---------------------------------------------------------------------------

// Public client with a verified publisher, so any Cloudflare account can authorize it.
// https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/#private-and-public-clients
export const CLOUDFLARE_CLIENT_ID = 'b069469b434a570ab6e591f07d1a04d3'
const AUTHORIZE_URL = 'https://dash.cloudflare.com/oauth2/auth'
const TOKEN_URL = 'https://dash.cloudflare.com/oauth2/token'
/** The only redirect URI registered on the client: Cloudflare does not accept random loopback ports. */
const CLOUDFLARE_REDIRECT: LoopbackRedirect = { host: 'localhost', port: 8089 }
/** Minimum scopes. zone-settings.write is only needed to turn on Email Routing DNS. */
export const CLOUDFLARE_SCOPES = [
  'zone.read',
  'zone-settings.write',
  'email-routing-rule.write',
  'email-sending.write',
  'workers-scripts.write',
  'workers-r2.write',
  'offline_access',
]
const TOKEN_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_TOKEN_LIFETIME_S = 3600
/** Refresh this long before expiry, so a token never expires in the middle of a command. */
const TOKEN_EXPIRY_MARGIN_MS = 60_000

export interface CloudflareTokens {
  accessToken: string
  refreshToken: string
  /** Epoch ms. */
  expiresAt: number
  scope: string
}

/** Stored in Account.tokens for cloudflare accounts. accountId and zoneId cache setup's lookups. */
export interface CloudflareAccountTokens extends CloudflareTokens {
  domain: string
  accountId: string
  zoneId: string
  /** The zone apex, e.g. example.com for mail.example.com. Missing in rows saved before it existed. */
  zoneName?: string
}

export function tokensExpired(tokens: CloudflareTokens): boolean {
  return tokens.expiresAt - TOKEN_EXPIRY_MARGIN_MS <= Date.now()
}

async function tokenRequest({ body, domain }: { body: Record<string, string>; domain: string }): Promise<CloudflareTokens | CloudflareAuthError | ApiError> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...body, client_id: CLOUDFLARE_CLIENT_ID }),
    signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
  }).catch((cause) => new ApiError({ reason: `Cloudflare token request failed: ${String(cause)}`, cause }))
  if (res instanceof Error) return res
  const json = await (res.json() as Promise<Record<string, unknown>>).catch(
    (cause) => new ApiError({ reason: `Invalid Cloudflare token response (HTTP ${res.status})`, cause }),
  )
  if (json instanceof Error) return json
  if (!res.ok || typeof json.access_token !== 'string') {
    const reason = String(json.error_description ?? json.error ?? `HTTP ${res.status}`)
    return new CloudflareAuthError({ domain, reason })
  }
  return {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : body.refresh_token ?? '',
    expiresAt: Date.now() + Number(json.expires_in ?? DEFAULT_TOKEN_LIFETIME_S) * 1000,
    scope: String(json.scope ?? ''),
  }
}

/** Browser consent, then code exchange. Each login is a separate grant with its own refresh token chain. */
export async function loginCloudflare({ domain, options }: { domain: string; options: BrowserAuthOptions }) {
  const pkce = createPkce()
  const grant = await waitForOAuthCode({
    buildAuthUrl: ({ redirectUri, state }) => {
      const url = new URL(AUTHORIZE_URL)
      url.search = new URLSearchParams({
        response_type: 'code',
        client_id: CLOUDFLARE_CLIENT_ID,
        redirect_uri: redirectUri,
        scope: CLOUDFLARE_SCOPES.join(' '),
        state,
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
      }).toString()
      return url.toString()
    },
    redirect: CLOUDFLARE_REDIRECT,
    loginCommand: `zele domain setup ${domain}`,
    provider: 'Cloudflare',
    ...options,
  })
  if (grant instanceof Error) return grant
  return tokenRequest({
    domain,
    body: { grant_type: 'authorization_code', code: grant.code, redirect_uri: grant.redirectUri, code_verifier: pkce.verifier },
  })
}

/** Cloudflare rotates refresh tokens: the caller must save the returned pair. */
export function refreshCloudflareTokens({ refreshToken, domain }: { refreshToken: string; domain: string }) {
  return tokenRequest({ domain, body: { grant_type: 'refresh_token', refresh_token: refreshToken } })
}

// ---------------------------------------------------------------------------
// SDK boundary
// ---------------------------------------------------------------------------

/** Lazy: the SDK takes ~100 ms to load, and only cloudflare accounts need it. */
export async function createCloudflare({ accessToken }: { accessToken: string }): Promise<Cloudflare> {
  const { default: CloudflareSdk } = await import('cloudflare')
  return new CloudflareSdk({ apiToken: accessToken })
}

type SdkError = { status?: number; errors?: Array<{ code?: number; message?: string }>; message?: string }

const HTTP_UNAUTHORIZED = 401
const HTTP_FORBIDDEN = 403
const HTTP_NOT_FOUND = 404

export function cloudflareStatus(err: unknown): number | undefined {
  return (err as SdkError | undefined)?.status
}

/** Cloudflare error codes from an SDK error, e.g. 10208 for plan-restricted sends. */
export function cloudflareErrorCodes(err: unknown): number[] {
  return ((err as SdkError | undefined)?.errors ?? []).map((e) => e.code ?? 0)
}

/** Converts an SDK exception to a value. 401 means the token is dead, 403 a missing scope. */
export function cloudflareError({ action, domain, err }: { action: string; domain: string; err: unknown }): CloudflareApiError | CloudflareAuthError {
  const e = err as SdkError
  const messages = (e?.errors ?? []).map((x) => x.message).filter(Boolean).join('; ')
  const reason = messages || e?.message || String(err)
  if (e?.status === HTTP_UNAUTHORIZED) {
    return new CloudflareAuthError({ domain, reason, cause: err })
  }
  if (e?.status === HTTP_FORBIDDEN) {
    return new CloudflareApiError({ action, reason: `permission denied (${reason}). Sign in again and allow every permission: zele domain setup ${domain}`, cause: err })
  }
  return new CloudflareApiError({ action, reason, cause: err })
}

/** The one place SDK promises turn into values. */
export function cfCall<T>({ action, domain, run }: { action: string; domain: string; run: () => Promise<T> }) {
  return run().catch((err: unknown) => cloudflareError({ action, domain, err }))
}

/** Like cfCall, but a 404 becomes null. */
function cfFind<T>({ action, domain, run }: { action: string; domain: string; run: () => Promise<T> }) {
  return run().catch((err: unknown) => (cloudflareStatus(err) === HTTP_NOT_FOUND ? null : cloudflareError({ action, domain, err })))
}

// ---------------------------------------------------------------------------
// Setup steps. Each one is idempotent and reports what it did.
// ---------------------------------------------------------------------------

/** MX hosts of Cloudflare Email Routing, e.g. route1.mx.cloudflare.net or amir.mx.cloudflare.net. */
const EMAIL_ROUTING_MX_SUFFIX = '.mx.cloudflare.net'
const DNS_TIMEOUT_MS = 5_000
const DNS_TRIES = 2
/** The host has no MX records. Node reports ENODATA, Bun ENOTFOUND for the same answer. */
const NO_MX_CODES = new Set(['ENODATA', 'ENOTFOUND'])

/**
 * Email Routing replaces the MX records of the exact host it is enabled on, so an MX that points
 * elsewhere is a mailbox setup would cut off. Email Routing MX records only say that Cloudflare
 * already routes the host, not that zele owns it: ensureRouting checks who owns the rules.
 * A null MX ("0 .") receives no mail.
 */
export function mailProviderConflict({ domain, records }: { domain: string; records: Array<{ exchange: string; priority: number }> }): MailProviderMxError | null {
  const hosts = [...records]
    .sort((a, b) => a.priority - b.priority)
    .map((r) => r.exchange.toLowerCase().replace(/\.$/, ''))
    .filter((host) => host !== '' && !host.endsWith(EMAIL_ROUTING_MX_SUFFIX))
  if (hosts.length === 0) return null
  const subdomain = domain.startsWith('mail.') ? `inbox.${domain.slice('mail.'.length)}` : `mail.${domain}`
  return new MailProviderMxError({ domain, hosts: [...new Set(hosts)].join(', '), subdomain })
}

/** Public DNS lookup, so setup can stop before login and needs no DNS permission in the OAuth grant. */
export async function checkMailProvider({ domain }: { domain: string }): Promise<MailProviderMxError | ApiError | null> {
  const resolver = new dns.promises.Resolver({ timeout: DNS_TIMEOUT_MS, tries: DNS_TRIES })
  const records = await resolver.resolveMx(domain).catch((cause: NodeJS.ErrnoException) => {
    if (NO_MX_CODES.has(cause.code ?? '')) return []
    return new ApiError({ reason: `MX lookup for ${domain} failed (${cause.code ?? String(cause)}). Check your network, then run: zele domain setup ${domain}`, cause })
  })
  if (records instanceof Error) return records
  return mailProviderConflict({ domain, records })
}

export interface ZoneInfo {
  zoneId: string
  zoneName: string
  accountId: string
}

/** Finds the zone that holds the domain: the domain itself or a parent (mail.example.com is in example.com). */
export async function findZone({ cf, domain }: { cf: Cloudflare; domain: string }) {
  const labels = domain.split('.')
  const candidates = labels.slice(0, -1).map((_, i) => labels.slice(i).join('.'))
  for (const name of candidates) {
    const page = await cfCall({ action: `zone lookup for ${name}`, domain, run: () => cf.zones.list({ name }) })
    if (page instanceof Error) return page
    const zone = page.result[0]
    if (!zone) continue
    if (zone.status !== 'active') {
      return new DomainNotActiveError({ domain, status: zone.status ?? 'unknown', nameServers: zone.name_servers.join(' and ') })
    }
    const info: ZoneInfo = { zoneId: zone.id, zoneName: zone.name, accountId: zone.account.id ?? '' }
    return info
  }
  return new DomainNotOnCloudflareError({ domain })
}

export type StepResult = 'created' | 'exists' | 'skipped' | `updated ${string}`

/** Creates the bucket and its .zele marker, or checks that an existing bucket is ours. */
export async function ensureBucket({ cf, accountId, domain }: { cf: Cloudflare; accountId: string; domain: string }): Promise<StepResult | CloudflareApiError | CloudflareConflictError | CloudflareAuthError> {
  const bucket = await cfFind({ action: 'R2 bucket lookup', domain, run: () => cf.r2.buckets.get(BUCKET_NAME, { account_id: accountId }) })
  if (bucket instanceof Error) return r2Hint(bucket)

  if (bucket) {
    const marker = await cfFind({
      action: 'R2 bucket check',
      domain,
      run: () => cf.r2.buckets.objects.get(BUCKET_MARKER_KEY, { account_id: accountId, bucket_name: BUCKET_NAME }),
    })
    if (marker instanceof Error) return marker
    if (marker) return 'exists'
    const page = await cfCall({ action: 'R2 list', domain, run: () => cf.r2.buckets.objects.list(BUCKET_NAME, { account_id: accountId, per_page: 1 }) })
    if (page instanceof Error) return page
    if (page.result.length > 0) {
      return new CloudflareConflictError({ resource: `R2 bucket ${BUCKET_NAME}`, hint: 'Rename or delete it in the Cloudflare dashboard, then run setup again.' })
    }
  }
  if (!bucket) {
    const created = await cfCall({ action: 'R2 bucket create', domain, run: () => cf.r2.buckets.create({ account_id: accountId, name: BUCKET_NAME }) })
    if (created instanceof Error) return r2Hint(created)
  }
  const marked = await cfCall({
    action: 'R2 marker upload',
    domain,
    run: () => cf.r2.buckets.objects.upload(BUCKET_MARKER_KEY, 'Created by zele. Holds the mail of zele custom domains.', { account_id: accountId, bucket_name: BUCKET_NAME }),
  })
  if (marked instanceof Error) return marked
  return 'created'
}

/** R2 needs a one-time subscription in the dashboard before the API can create buckets. */
function r2Hint<E extends Error>(err: E): E | CloudflareApiError {
  if (!/enable R2|R2 is not enabled/i.test(err.message)) return err
  return new CloudflareApiError({
    action: 'R2 bucket create',
    reason: 'R2 is not enabled on this Cloudflare account. Enable it once at https://dash.cloudflare.com/?to=/:account/r2/overview (free tier, needs a payment method), then run setup again.',
    cause: err,
  })
}

/** Deployed Worker version, null when there is no Worker. A same-named Worker without our binding is a conflict. */
export async function deployedWorkerVersion({ cf, accountId, domain }: { cf: Cloudflare; accountId: string; domain: string }) {
  const settings = await cfFind({ action: 'Worker lookup', domain, run: () => cf.workers.scripts.scriptAndVersionSettings.get(WORKER_NAME, { account_id: accountId }) })
  if (settings instanceof Error) return settings
  if (settings === null) return null
  const binding = (settings.bindings ?? []).find((b) => b.name === WORKER_VERSION_BINDING)
  if (binding?.type !== 'plain_text') {
    return new CloudflareConflictError({ resource: `Worker ${WORKER_NAME}`, hint: 'Rename or delete it in the Cloudflare dashboard, then run setup again.' })
  }
  return Number(binding.text)
}

/** Uploads WORKER_JS when missing or older. Never downgrades a Worker deployed by a newer zele. */
export async function ensureWorker({ cf, accountId, domain }: { cf: Cloudflare; accountId: string; domain: string }): Promise<StepResult | WorkerNewerError | CloudflareApiError | CloudflareConflictError | CloudflareAuthError> {
  const deployed = await deployedWorkerVersion({ cf, accountId, domain })
  if (deployed instanceof Error) return deployed
  if (deployed !== null && deployed > WORKER_VERSION) return new WorkerNewerError({ deployed: String(deployed), supported: String(WORKER_VERSION) })
  if (deployed === WORKER_VERSION) return 'exists'

  // TODO: use cf.workers.scripts.update once its multipart body works under Bun. Bun sent the
  // raw multipart text as worker.js ("Invalid left-hand side expression" at worker.js:1:4).
  const form = new FormData()
  form.append('metadata', new Blob([JSON.stringify({
    main_module: 'worker.js',
    compatibility_date: WORKER_COMPATIBILITY_DATE,
    bindings: [
      { type: 'r2_bucket', name: 'MAIL', bucket_name: BUCKET_NAME },
      { type: 'plain_text', name: WORKER_VERSION_BINDING, text: String(WORKER_VERSION) },
    ],
  })], { type: 'application/json' }))
  form.append('worker.js', new Blob([WORKER_JS], { type: 'application/javascript+module' }), 'worker.js')
  const uploaded = await cfCall({
    action: 'Worker upload',
    domain,
    run: () => cf.put(`/accounts/${accountId}/workers/scripts/${WORKER_NAME}`, { body: form }).then(() => 'uploaded' as const),
  })
  if (uploaded instanceof Error) return uploaded
  return deployed === null ? 'created' : `updated v${deployed} → v${WORKER_VERSION}`
}

/** Onboards the domain for Email Sending. Cloudflare adds the DKIM, SPF and bounce records itself. */
export async function ensureSending({ cf, zoneId, domain }: { cf: Cloudflare; zoneId: string; domain: string }): Promise<StepResult | CloudflareApiError | CloudflareAuthError> {
  const list = await cfCall({ action: 'Email Sending lookup', domain, run: () => cf.emailSending.subdomains.list({ zone_id: zoneId }) })
  if (list instanceof Error) return list
  if (list.result.some((s) => s.name === domain)) return 'exists'
  const created = await cfCall({ action: 'Email Sending onboarding', domain, run: () => cf.emailSending.subdomains.create({ zone_id: zoneId, name: domain }) })
  if (created instanceof Error) return created
  return 'created'
}

type RoutingAction = { type?: string; value?: string[] }
type RoutingMatcher = { type?: string; value?: string }

function sendsToWorker(actions: RoutingAction[] | undefined): boolean {
  return (actions ?? []).some((a) => a.type === 'worker' && (a.value ?? []).includes(WORKER_NAME))
}

function matchesAddress(matchers: RoutingMatcher[] | undefined, address: string): boolean {
  return (matchers ?? []).some((m) => m.type === 'literal' && m.value?.toLowerCase() === address)
}

type RoutingRule = { id?: string; enabled?: boolean; actions?: RoutingAction[]; matchers?: RoutingMatcher[] }

/** Every routing rule of the zone. One list call returns at most 50, so iterate the pages. */
function listRoutingRules({ cf, zoneId, domain }: { cf: Cloudflare; zoneId: string; domain: string }) {
  return cfCall({
    action: 'Email Routing rules lookup',
    domain,
    run: async () => {
      const rules: RoutingRule[] = []
      for await (const rule of cf.emailRouting.rules.list({ zone_id: zoneId, per_page: 50 })) rules.push(rule)
      return rules
    },
  })
}

export type RoutingMode = 'catch-all' | 'address'

/**
 * Catch-all exists only at the zone apex. Without an explicit mode, a rerun keeps the live mode,
 * so `zele domain setup <domain>` never widens address-only routing to catch-all.
 */
export function pickRoutingMode({ requested, apex, catchAllIsOurs, addressRuleIsOurs }: {
  requested: RoutingMode | undefined
  apex: boolean
  catchAllIsOurs: boolean
  addressRuleIsOurs: boolean
}): RoutingMode {
  if (!apex) return 'address'
  if (requested) return requested
  if (catchAllIsOurs) return 'catch-all'
  return addressRuleIsOurs ? 'address' : 'catch-all'
}

/**
 * Turns on Email Routing (MX, SPF, DKIM) for the domain, then routes its mail to the Worker.
 * `mode` undefined keeps the current routing mode (see pickRoutingMode).
 * Never takes over a catch-all or address rule that sends mail somewhere else.
 */
export async function ensureRouting({ cf, zoneId, zoneName, domain, mode: requested, address }: {
  cf: Cloudflare
  zoneId: string
  zoneName: string
  domain: string
  mode: RoutingMode | undefined
  address: string
}): Promise<{ step: StepResult; mode: RoutingMode } | CloudflareApiError | CloudflareAuthError | CloudflareConflictError> {
  const apex = domain === zoneName
  const settings = await cfCall({ action: 'Email Routing lookup', domain, run: () => cf.emailRouting.get({ zone_id: zoneId }) })
  if (settings instanceof Error) return settings
  // The zone flag says nothing about a subdomain's MX records, so subdomains always ask. name is only for subdomains.
  if (!apex || !settings.enabled) {
    const dns = await cfCall({
      action: 'Email Routing DNS setup',
      domain,
      run: () => cf.emailRouting.dns.create({ zone_id: zoneId, name: apex ? undefined : domain }),
    })
    if (dns instanceof Error) return mxHint({ err: dns, domain })
  }

  const workerAction = { type: 'worker' as const, value: [WORKER_NAME] }
  const current = await cfCall({ action: 'Email Routing catch-all lookup', domain, run: () => cf.emailRouting.rules.catchAlls.get({ zone_id: zoneId }) })
  if (current instanceof Error) return current
  const catchAllIsOurs = Boolean(current.enabled) && sendsToWorker(current.actions)
  const rules = await listRoutingRules({ cf, zoneId, domain })
  if (rules instanceof Error) return rules
  const addressRuleIsOurs = rules.some(
    (r) => r.enabled && sendsToWorker(r.actions) && (r.matchers ?? []).some((m) => m.type === 'literal' && m.value?.toLowerCase().endsWith(`@${domain}`)),
  )
  const mode = pickRoutingMode({ requested, apex, catchAllIsOurs, addressRuleIsOurs })

  if (mode === 'catch-all') {
    if (catchAllIsOurs) return { step: 'exists', mode }
    const usedElsewhere = Boolean(current.enabled) && (current.actions ?? []).some((a) => a.type !== 'drop')
    if (usedElsewhere) {
      return new CloudflareConflictError({
        resource: `The Email Routing catch-all of ${domain}`,
        hint: `It already sends mail elsewhere. Run: zele domain setup ${domain} --no-catch-all, or change the catch-all rule in the Cloudflare dashboard.`,
      })
    }
    const updated = await cfCall({
      action: 'Email Routing catch-all update',
      domain,
      run: () => cf.emailRouting.rules.catchAlls.update({ zone_id: zoneId, actions: [workerAction], matchers: [{ type: 'all' }], enabled: true, name: 'zele' }),
    })
    if (updated instanceof Error) return updated
    return { step: 'created', mode }
  }

  // Address only: route the address first, then turn off our own catch-all. Never someone else's.
  const forAddress = rules.filter((r) => matchesAddress(r.matchers, address))
  const foreign = forAddress.find((r) => r.enabled && !sendsToWorker(r.actions))
  if (foreign) {
    return new CloudflareConflictError({ resource: `An Email Routing rule for ${address}`, hint: 'It sends mail elsewhere. Pick another --address, or delete that rule in the Cloudflare dashboard.' })
  }
  const ours = forAddress.find((r) => sendsToWorker(r.actions))
  const ruleResult: StepResult | CloudflareApiError | CloudflareAuthError = await (async () => {
    if (ours?.enabled) return 'exists'
    const rule = {
      zone_id: zoneId,
      actions: [workerAction],
      matchers: [{ type: 'literal' as const, field: 'to' as const, value: address }],
      enabled: true,
      name: `zele ${address}`,
    }
    const ruleId = ours?.id
    const saved = ruleId
      ? await cfCall({ action: 'Email Routing rule update', domain, run: () => cf.emailRouting.rules.update(ruleId, rule) })
      : await cfCall({ action: 'Email Routing rule create', domain, run: () => cf.emailRouting.rules.create(rule) })
    if (saved instanceof Error) return saved
    return 'created'
  })()
  if (ruleResult instanceof Error) return ruleResult

  if (apex && catchAllIsOurs) {
    const off = await cfCall({
      action: 'Email Routing catch-all update',
      domain,
      run: () => cf.emailRouting.rules.catchAlls.update({ zone_id: zoneId, actions: [{ type: 'drop' }], matchers: [{ type: 'all' }], enabled: false }),
    })
    if (off instanceof Error) return off
  }
  return { step: ruleResult, mode }
}

export interface DomainStatus {
  worker: string
  sending: string
  receiving: string
  /** Addresses that have stored mail, each a separate mailbox. */
  mailboxes: string[]
}

/** Read-only health check, used by `zele domain status`. */
export async function domainStatus({ cf, accountId, zoneId, zoneName, domain, address }: {
  cf: Cloudflare
  accountId: string
  zoneId: string
  zoneName: string
  domain: string
  address: string
}) {
  const [version, sending, routing, catchAll, rules, mailboxes] = await Promise.all([
    deployedWorkerVersion({ cf, accountId, domain }),
    cfCall({ action: 'Email Sending lookup', domain, run: () => cf.emailSending.subdomains.list({ zone_id: zoneId }) }),
    cfCall({ action: 'Email Routing lookup', domain, run: () => cf.emailRouting.get({ zone_id: zoneId }) }),
    cfCall({ action: 'Email Routing catch-all lookup', domain, run: () => cf.emailRouting.rules.catchAlls.get({ zone_id: zoneId }) }),
    listRoutingRules({ cf, zoneId, domain }),
    listMailboxes({ cf, accountId, domain }),
  ])
  if (version instanceof Error) return version
  if (mailboxes instanceof Error) return mailboxes
  if (sending instanceof Error) return sending
  if (routing instanceof Error) return routing
  if (catchAll instanceof Error) return catchAll
  if (rules instanceof Error) return rules

  const worker = version === null
    ? 'missing'
    : version < WORKER_VERSION
      ? `v${version} (outdated, this zele has v${WORKER_VERSION})`
      : version > WORKER_VERSION
        ? `v${version} (newer than this zele, update zele)`
        : `v${version} (up to date)`
  const subdomain = sending.result.find((s) => s.name === domain)
  const routesAll = domain === zoneName && Boolean(catchAll.enabled) && sendsToWorker(catchAll.actions)
  const routesAddress = rules.some((r) => r.enabled && matchesAddress(r.matchers, address) && sendsToWorker(r.actions))
  const receiving = !routing.enabled
    ? `off (Email Routing ${routing.status ?? 'disabled'})`
    : routesAll
      ? `every address @${domain} (catch-all)`
      : routesAddress
        ? `only ${address}`
        : `off (no routing rule points to the ${WORKER_NAME} Worker)`
  const status: DomainStatus = {
    worker,
    sending: !subdomain ? 'off (domain not onboarded)' : subdomain.enabled ? 'ready' : 'pending DNS',
    receiving,
    mailboxes: mailboxes.map((m) => `${decodeMailbox(m)}@${domain}`),
  }
  return status
}

/** Stops routing the domain's mail to the Worker. Rules of other domains and services are left alone. */
export async function removeRouting({ cf, zoneId, zoneName, domain }: { cf: Cloudflare; zoneId: string; zoneName: string; domain: string }): Promise<number | CloudflareApiError | CloudflareAuthError> {
  let removed = 0
  if (domain === zoneName) {
    const catchAll = await cfCall({ action: 'Email Routing catch-all lookup', domain, run: () => cf.emailRouting.rules.catchAlls.get({ zone_id: zoneId }) })
    if (catchAll instanceof Error) return catchAll
    if (sendsToWorker(catchAll.actions)) {
      const off = await cfCall({
        action: 'Email Routing catch-all update',
        domain,
        run: () => cf.emailRouting.rules.catchAlls.update({ zone_id: zoneId, actions: [{ type: 'drop' }], matchers: [{ type: 'all' }], enabled: false }),
      })
      if (off instanceof Error) return off
      removed++
    }
  }
  const rules = await listRoutingRules({ cf, zoneId, domain })
  if (rules instanceof Error) return rules
  for (const rule of rules) {
    const onDomain = (rule.matchers ?? []).some((m) => m.type === 'literal' && m.value?.toLowerCase().endsWith(`@${domain}`))
    if (!onDomain || !sendsToWorker(rule.actions) || !rule.id) continue
    const ruleId = rule.id
    const deleted = await cfCall({ action: 'Email Routing rule delete', domain, run: () => cf.emailRouting.rules.delete(ruleId, { zone_id: zoneId }) })
    if (deleted instanceof Error) return deleted
    removed++
  }
  return removed
}

/** Deletes every stored message of the domain (all folders). Returns the count. */
export async function deleteDomainMail({ cf, accountId, domain }: { cf: Cloudflare; accountId: string; domain: string }): Promise<number | CloudflareApiError | CloudflareAuthError> {
  let deleted = 0
  while (true) {
    const page = await cfCall({ action: 'R2 list', domain, run: () => cf.r2.buckets.objects.list(BUCKET_NAME, { account_id: accountId, prefix: `${domain}/`, per_page: 1000 }) })
    if (page instanceof Error) return page
    const keys = page.result.map((o) => o.key).filter((k): k is string => Boolean(k))
    if (keys.length === 0) return deleted
    for (const key of keys) {
      const removed = await cfCall({ action: 'R2 delete', domain, run: () => cf.r2.buckets.objects.delete(key, { account_id: accountId, bucket_name: BUCKET_NAME }) })
      if (removed instanceof Error) return removed
      deleted++
    }
  }
}

function mxHint({ err, domain }: { err: CloudflareApiError | CloudflareAuthError; domain: string }): CloudflareApiError | CloudflareAuthError {
  if (!/\bMX\b/i.test(err.message)) return err
  return new CloudflareApiError({
    action: 'Email Routing DNS setup',
    reason: `${domain} already has MX records for another mail provider, and Email Routing would replace them. Use a subdomain instead (zele domain setup mail.${domain}), or delete the old MX records in the Cloudflare DNS dashboard and run setup again.`,
    cause: err,
  })
}

// ---------------------------------------------------------------------------
// Pure helpers for R2 keys and metadata
// ---------------------------------------------------------------------------

export const CLOUDFLARE_FOLDERS = ['inbox', 'sent', 'archive', 'trash'] as const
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

/**
 * Encoded mailboxes of the domain that hold any mail: one delimited list call per 1000.
 * R2 returns them in key order.
 */
export async function listMailboxes({ cf, accountId, domain }: { cf: Cloudflare; accountId: string; domain: string }) {
  const mailboxes: string[] = []
  let cursor: string | undefined
  while (true) {
    const page = await cfCall({
      action: 'R2 list',
      domain,
      run: () => cf.r2.buckets.objects.list(BUCKET_NAME, { account_id: accountId, prefix: `${domain}/`, delimiter: '/', per_page: 1000, cursor }),
    })
    if (page instanceof Error) return page
    // delimited and is_truncated are in the REST response but not in the SDK type.
    const info = page.result_info as { cursor?: string; is_truncated?: boolean; delimited?: string[] } | undefined
    for (const prefix of info?.delimited ?? []) {
      const mailbox = prefix.slice(domain.length + 1, -1)
      if (decodeMailbox(mailbox) !== null) mailboxes.push(mailbox)
    }
    if (!info?.is_truncated || !info.cursor) return mailboxes
    cursor = info.cursor
  }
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

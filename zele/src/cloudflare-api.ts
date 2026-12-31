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
// Mail apps (IMAP and SMTP) are optional: `zele domain imap enable` adds a fetch API to the same
// Worker, for the zele mail gateway. See docs/imap-gateway.md.
//
//   mail app ─► mail.zele.sh gateway ─HTTPS─► zele-mail.<domain> ─► Worker fetch() ─► Mailbox DO + R2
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
import { WORKER_JS } from './domain-worker.generated.js'
import {
  appPasswordKey,
  appPasswordPrefix,
  decodeMailbox,
  encodeMailbox,
  forwardKey,
  generateAppPassword,
  hashAppSecret,
  parseAppPasswordKey,
  parseForwardRecord,
  parseObjectKey,
  type AppPasswordRecord,
  type ForwardRecord,
} from './mail-keys.js'
import { createPkce, waitForOAuthCode, type BrowserAuthOptions, type LoopbackRedirect } from './oauth-callback-server.js'

export * from './mail-keys.js'
export { WORKER_JS }

// ---------------------------------------------------------------------------
// Names and versions
// ---------------------------------------------------------------------------

/** One Worker and one bucket per Cloudflare account, shared by all zele domains in it. */
export const WORKER_NAME = 'zele-domain-mail'
export const BUCKET_NAME = 'zele-domain-mail'
/** Written to the bucket on creation. A same-named bucket without it is not ours. */
const BUCKET_MARKER_KEY = '.zele'
/**
 * Bump only when WORKER_JS changes (domain-worker/ builds it). Setup redeploys older Workers and
 * refuses to downgrade newer ones. Keep ZELE_WORKER_VERSION in domain-worker/wrangler.jsonc the same.
 */
export const WORKER_VERSION = 11
const WORKER_VERSION_BINDING = 'ZELE_WORKER_VERSION'

/** Hint when this zele has a newer Worker than the one saved for the domain. No Cloudflare request. */
export function workerUpdateHint({ domain, workerVersion }: { domain: string; workerVersion?: number }): string | null {
  if (workerVersion !== undefined && workerVersion >= WORKER_VERSION) return null
  const saved = workerVersion === undefined ? 'older' : `v${workerVersion}`
  return `The ${WORKER_NAME} Worker for ${domain} is ${saved}, this zele has v${WORKER_VERSION}. Update it: zele domain setup ${domain}`
}
const WORKER_COMPATIBILITY_DATE = '2026-11-01'

/** Where mail apps connect. One gateway for every domain; it holds no mail. */
export const GATEWAY_HOST = 'mail.zele.sh'
export const GATEWAY_IMAP_PORT = 993
export const GATEWAY_SMTP_PORT = 465
/** The gateway calls the Worker at this fixed name on the user's own domain, so it needs no directory. */
export function workerHostname(domain: string): string {
  return `zele-mail.${domain}`
}
/** Bindings only an IMAP-enabled Worker has. Without them its fetch() answers 404. */
const MAILBOX_BINDING = 'MAILBOX'
const MAILBOX_CLASS = 'Mailbox'
const MAILBOX_MIGRATION_TAG = 'v1'
const RATE_LIMIT_BINDING = 'RPC_LIMITER'
/** Any integer that is unique in the account: it names the counters of this limiter. */
const RATE_LIMIT_NAMESPACE = '7301'
/** Per client IP and Cloudflare location. All real traffic comes from the gateway, and a first sync is many calls. */
const RATE_LIMIT_PER_MINUTE = 1000
const SEND_BINDING = 'EMAIL'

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
  /** WORKER_VERSION of the zele that last deployed or checked the Worker from this machine. */
  workerVersion?: number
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

/**
 * The deployed Worker: its version and if it has the IMAP bindings. Null when there is no Worker.
 * A same-named Worker without our binding is a conflict.
 */
export async function deployedWorker({ cf, accountId, domain }: { cf: Cloudflare; accountId: string; domain: string }) {
  const settings = await cfFind({ action: 'Worker lookup', domain, run: () => cf.workers.scripts.scriptAndVersionSettings.get(WORKER_NAME, { account_id: accountId }) })
  if (settings instanceof Error) return settings
  if (settings === null) return null
  const bindings = settings.bindings ?? []
  const binding = bindings.find((b) => b.name === WORKER_VERSION_BINDING)
  if (binding?.type !== 'plain_text') {
    return new CloudflareConflictError({ resource: `Worker ${WORKER_NAME}`, hint: 'Rename or delete it in the Cloudflare dashboard, then run setup again.' })
  }
  return { version: Number(binding.text), imap: bindings.some((b) => b.name === MAILBOX_BINDING && b.type === 'durable_object_namespace') }
}

/**
 * Uploads WORKER_JS when missing or older. Never downgrades a Worker deployed by a newer zele.
 * imap: true adds the IMAP bindings (Durable Object, rate limiter, Email Sending). Undefined keeps
 * what is deployed, so a setup rerun never turns IMAP off and a plain setup deploys exactly the
 * receive-only Worker.
 */
export async function ensureWorker({ cf, accountId, domain, imap: requestedImap }: { cf: Cloudflare; accountId: string; domain: string; imap?: true }): Promise<StepResult | WorkerNewerError | CloudflareApiError | CloudflareConflictError | CloudflareAuthError> {
  const deployed = await deployedWorker({ cf, accountId, domain })
  if (deployed instanceof Error) return deployed
  if (deployed !== null && deployed.version > WORKER_VERSION) return new WorkerNewerError({ deployed: String(deployed.version), supported: String(WORKER_VERSION) })
  const imap = requestedImap ?? deployed?.imap ?? false
  if (deployed?.version === WORKER_VERSION && deployed.imap === imap) return 'exists'

  // TODO: use cf.workers.scripts.update once its multipart body works under Bun. Bun sent the
  // raw multipart text as worker.js ("Invalid left-hand side expression" at worker.js:1:4).
  const form = new FormData()
  form.append('metadata', new Blob([JSON.stringify({
    main_module: 'worker.js',
    compatibility_date: WORKER_COMPATIBILITY_DATE,
    // Workers Logs, so failed forwards (logged by email()) show in the dashboard.
    observability: { enabled: true },
    bindings: [
      { type: 'r2_bucket', name: 'MAIL', bucket_name: BUCKET_NAME },
      { type: 'plain_text', name: WORKER_VERSION_BINDING, text: String(WORKER_VERSION) },
      ...(imap
        ? [
            { type: 'durable_object_namespace', name: MAILBOX_BINDING, class_name: MAILBOX_CLASS },
            { type: 'ratelimit', name: RATE_LIMIT_BINDING, namespace_id: RATE_LIMIT_NAMESPACE, simple: { limit: RATE_LIMIT_PER_MINUTE, period: 60 } },
            { type: 'send_email', name: SEND_BINDING },
          ]
        : []),
    ],
    // The Durable Object class is created once, the first time the IMAP bindings are added.
    ...(imap && !deployed?.imap ? { migrations: { new_tag: MAILBOX_MIGRATION_TAG, new_sqlite_classes: [MAILBOX_CLASS] } } : {}),
  })], { type: 'application/json' }))
  form.append('worker.js', new Blob([WORKER_JS], { type: 'application/javascript+module' }), 'worker.js')
  const uploaded = await cfCall({
    action: 'Worker upload',
    domain,
    run: () => cf.put(`/accounts/${accountId}/workers/scripts/${WORKER_NAME}`, { body: form }).then(() => 'uploaded' as const),
  })
  if (uploaded instanceof Error) return uploaded
  if (deployed === null) return 'created'
  return deployed.version === WORKER_VERSION ? 'updated IMAP bindings' : `updated v${deployed.version} → v${WORKER_VERSION}`
}

// ---------------------------------------------------------------------------
// IMAP and SMTP for mail apps: gateway URL of the Worker, and app passwords in R2
// ---------------------------------------------------------------------------

/** The custom domain zele-mail.<domain> of the Worker, or null. */
async function findGatewayDomain({ cf, accountId, domain }: { cf: Cloudflare; accountId: string; domain: string }) {
  const hostname = workerHostname(domain)
  return cfCall({
    action: 'Worker custom domain lookup',
    domain,
    run: async () => {
      for await (const entry of cf.workers.domains.list({ account_id: accountId, hostname })) {
        if (entry.hostname === hostname) return entry
      }
      return null
    },
  })
}

/** True when mail apps can reach this domain: the Worker has the IMAP bindings and its zele-mail.<domain> URL. */
export async function gatewayEnabled({ cf, accountId, domain }: { cf: Cloudflare; accountId: string; domain: string }): Promise<boolean | CloudflareApiError | CloudflareAuthError | CloudflareConflictError> {
  const [deployed, existing] = await Promise.all([deployedWorker({ cf, accountId, domain }), findGatewayDomain({ cf, accountId, domain })])
  if (deployed instanceof Error) return deployed
  if (existing instanceof Error) return existing
  return Boolean(deployed?.imap) && existing?.service === WORKER_NAME
}

/** Attaches zele-mail.<domain> to the Worker. Cloudflare creates the DNS record and the certificate. */
export async function ensureGatewayDomain({ cf, accountId, zoneId, domain }: { cf: Cloudflare; accountId: string; zoneId: string; domain: string }): Promise<StepResult | CloudflareApiError | CloudflareAuthError | CloudflareConflictError> {
  const existing = await findGatewayDomain({ cf, accountId, domain })
  if (existing instanceof Error) return existing
  if (existing?.service === WORKER_NAME) return 'exists'
  if (existing) {
    return new CloudflareConflictError({ resource: `The hostname ${workerHostname(domain)}`, hint: `It belongs to the Worker ${existing.service}. Remove that custom domain in the Cloudflare dashboard, then run the command again.` })
  }
  const attached = await cfCall({
    action: 'Worker custom domain setup',
    domain,
    run: () => cf.workers.domains.update({ account_id: accountId, hostname: workerHostname(domain), service: WORKER_NAME, zone_id: zoneId }),
  })
  if (attached instanceof Error) return attached
  return 'created'
}

/** Detaches zele-mail.<domain>, so the gateway cannot reach the Worker for this domain. */
export async function removeGatewayDomain({ cf, accountId, domain }: { cf: Cloudflare; accountId: string; domain: string }): Promise<boolean | CloudflareApiError | CloudflareAuthError> {
  const existing = await findGatewayDomain({ cf, accountId, domain })
  if (existing instanceof Error) return existing
  if (!existing || existing.service !== WORKER_NAME) return false
  const removed = await cfCall({ action: 'Worker custom domain removal', domain, run: () => cf.workers.domains.delete(existing.id, { account_id: accountId }) })
  if (removed instanceof Error) return removed
  return true
}

export type AppPassword = { id: string; address: string; name: string; created: string }

/** App passwords of the domain, oldest first. Only the names and dates: the secrets are not stored. */
export async function listAppPasswords({ cf, accountId, domain }: { cf: Cloudflare; accountId: string; domain: string }): Promise<AppPassword[] | CloudflareApiError | CloudflareAuthError> {
  const keys: string[] = []
  let cursor: string | undefined
  while (true) {
    const page = await cfCall({
      action: 'R2 list',
      domain,
      run: () => cf.r2.buckets.objects.list(BUCKET_NAME, { account_id: accountId, prefix: appPasswordPrefix({ domain }), per_page: 1000, cursor }),
    })
    if (page instanceof Error) return page
    keys.push(...page.result.map((object) => object.key ?? ''))
    // is_truncated is in the REST response but not in the SDK type.
    const info = page.result_info as { cursor?: string; is_truncated?: boolean } | undefined
    if (!info?.is_truncated || !info.cursor) break
    cursor = info.cursor
  }
  const passwords: AppPassword[] = []
  for (const key of keys) {
    const parsed = parseAppPasswordKey(key)
    const local = parsed ? decodeMailbox(parsed.mailbox) : null
    if (!parsed || local === null) continue
    const record = await cf.r2.buckets.objects
      .get(key, { account_id: accountId, bucket_name: BUCKET_NAME })
      .then((response) => response.json() as Promise<Partial<AppPasswordRecord>>)
      .catch((err: unknown) => cloudflareError({ action: 'R2 read', domain, err }))
    if (record instanceof Error) return record
    passwords.push({ id: parsed.id, address: `${local}@${domain}`, name: String(record.name ?? ''), created: String(record.createdAt ?? '') })
  }
  return passwords.sort((a, b) => (a.created < b.created ? -1 : 1))
}

/** Creates an app password for one address. The returned password is shown once; R2 keeps only its hash. */
export async function createAppPassword({ cf, accountId, domain, address, name }: { cf: Cloudflare; accountId: string; domain: string; address: string; name: string }) {
  const mailbox = encodeMailbox(address)
  if (mailbox === null) return new CloudflareApiError({ action: 'app password', reason: `${address} is not a valid mailbox address` })
  const generated = generateAppPassword()
  const record: AppPasswordRecord = { v: 1, hash: await hashAppSecret(generated.secret), name, createdAt: new Date().toISOString() }
  const stored = await cfCall({
    action: 'R2 write',
    domain,
    run: () =>
      cf.r2.buckets.objects.upload(appPasswordKey({ domain, mailbox, id: generated.id }), JSON.stringify(record), { account_id: accountId, bucket_name: BUCKET_NAME }, {
        headers: { 'content-type': 'application/json' },
      }),
  })
  if (stored instanceof Error) return stored
  return { id: generated.id, password: generated.password }
}

/** Deletes app passwords by id, or every app password of the domain. Mail apps that use them stop within a minute. */
export async function deleteAppPasswords({ cf, accountId, domain, ids }: { cf: Cloudflare; accountId: string; domain: string; ids?: string[] }): Promise<AppPassword[] | CloudflareApiError | CloudflareAuthError> {
  const passwords = await listAppPasswords({ cf, accountId, domain })
  if (passwords instanceof Error) return passwords
  const doomed = passwords.filter((password) => !ids || ids.includes(password.id))
  for (const password of doomed) {
    const key = appPasswordKey({ domain, mailbox: encodeMailbox(password.address) ?? '', id: password.id })
    const removed = await cfCall({ action: 'R2 delete', domain, run: () => cf.r2.buckets.objects.delete(key, { account_id: accountId, bucket_name: BUCKET_NAME }) })
    if (removed instanceof Error) return removed
  }
  return doomed
}

// ---------------------------------------------------------------------------
// Forwarding: the Worker reads .zele-forward/<domain> on every received mail
// ---------------------------------------------------------------------------

/** Forward addresses of the domain, empty when forwarding is off. */
export async function readForward({ cf, accountId, domain }: { cf: Cloudflare; accountId: string; domain: string }): Promise<string[] | CloudflareApiError | CloudflareAuthError> {
  const record = await cfFind({
    action: 'R2 read',
    domain,
    run: () => cf.r2.buckets.objects.get(forwardKey(domain), { account_id: accountId, bucket_name: BUCKET_NAME }).then((response) => response.text()),
  })
  if (record instanceof Error) return record
  return record === null ? [] : parseForwardRecord({ domain, text: record })
}

/** Replaces the forward addresses. An empty list deletes the record, which turns forwarding off. */
export async function writeForward({ cf, accountId, domain, addresses }: { cf: Cloudflare; accountId: string; domain: string; addresses: string[] }) {
  const key = forwardKey(domain)
  if (addresses.length === 0) {
    const removed = await cfFind({ action: 'R2 delete', domain, run: () => cf.r2.buckets.objects.delete(key, { account_id: accountId, bucket_name: BUCKET_NAME }) })
    return removed instanceof Error ? removed : null
  }
  const record: ForwardRecord = { v: 1, to: addresses }
  const stored = await cfCall({
    action: 'R2 write',
    domain,
    run: () => cf.r2.buckets.objects.upload(key, JSON.stringify(record), { account_id: accountId, bucket_name: BUCKET_NAME }, { headers: { 'content-type': 'application/json' } }),
  })
  return stored instanceof Error ? stored : null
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

/**
 * cf CLI commands that move a rule that sends mail elsewhere to zele, and back. Setup never
 * takes it over: an old Worker can do more than forward (webhooks, auto-replies), which would silently stop.
 */
export function takeoverHint({ zoneName, domain, rule, actions }: {
  zoneName: string
  domain: string
  rule: { catchAll: true } | { id: string; address: string }
  actions: RoutingAction[] | undefined
}): string {
  const workers = (actions ?? []).filter((a) => a.type === 'worker').flatMap((a) => a.value ?? [])
  const forwards = (actions ?? []).filter((a) => a.type === 'forward').flatMap((a) => a.value ?? [])
  const target = workers.length > 0 ? `the Worker ${workers.join(', ')}` : forwards.length > 0 ? forwards.join(', ') : 'another destination'
  const matchers = 'catchAll' in rule ? [{ type: 'all' }] : [{ type: 'literal', field: 'to', value: rule.address }]
  const update = 'catchAll' in rule ? 'cf email-routing rules catch-all update' : `cf email-routing rules update ${rule.id}`
  const command = (to: RoutingAction[]) => `${update} --zone ${zoneName} --enabled --matchers '${JSON.stringify(matchers)}' --actions '${JSON.stringify(to)}'`
  // Forward targets become --forward, so those inboxes keep getting every mail.
  const forwardFlags = forwards.map((f) => ` --forward ${f}`).join('')
  const lines = [
    `It sends mail to ${target}. To move it to zele, update the rule with the Cloudflare CLI (npm i -g cf). Update the rule, do not delete it, so no mail bounces in between. Then run setup again:`,
    `  ${command([{ type: 'worker', value: [WORKER_NAME] }])}`,
    `  zele domain setup ${domain}${forwardFlags}`,
  ]
  if (workers.length > 0) lines.push(`Check first that ${workers.join(', ')} does nothing else you need, like webhooks or auto-replies: it stops getting this mail.`)
  if (actions?.length) lines.push(`To undo: ${command(actions.map((a) => ({ type: a.type, value: a.value })))}`)
  return lines.join('\n')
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
        hint: `${takeoverHint({ zoneName, domain, rule: { catchAll: true }, actions: current.actions })}\nOr keep it and route only one address to zele: zele domain setup ${domain} --no-catch-all --address <name>`,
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
    return new CloudflareConflictError({
      resource: `An Email Routing rule for ${address}`,
      hint: `${takeoverHint({ zoneName, domain, rule: { id: foreign.id ?? '<rule-id>', address }, actions: foreign.actions })}\nOr pick another --address.`,
    })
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
  /** Mail apps over the IMAP/SMTP gateway: "off", or "on" with the host mail apps use. */
  imap: string
  /** Addresses on another domain that also get every received mail. */
  forward: string[]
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
  const [deployed, sending, routing, catchAll, rules, mailboxes, gateway, forward] = await Promise.all([
    deployedWorker({ cf, accountId, domain }),
    cfCall({ action: 'Email Sending lookup', domain, run: () => cf.emailSending.subdomains.list({ zone_id: zoneId }) }),
    cfCall({ action: 'Email Routing lookup', domain, run: () => cf.emailRouting.get({ zone_id: zoneId }) }),
    cfCall({ action: 'Email Routing catch-all lookup', domain, run: () => cf.emailRouting.rules.catchAlls.get({ zone_id: zoneId }) }),
    listRoutingRules({ cf, zoneId, domain }),
    listMailboxes({ cf, accountId, domain }),
    findGatewayDomain({ cf, accountId, domain }),
    readForward({ cf, accountId, domain }),
  ])
  if (deployed instanceof Error) return deployed
  if (forward instanceof Error) return forward
  const version = deployed?.version ?? null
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
  // A login from before IMAP support cannot read custom domains: report that, do not fail the whole status.
  const imap = gateway instanceof Error
    ? `unknown (${gateway.message})`
    : gateway?.service === WORKER_NAME && deployed?.imap
      ? `on (${GATEWAY_HOST}, IMAP ${GATEWAY_IMAP_PORT}, SMTP ${GATEWAY_SMTP_PORT})`
      : 'off'
  const status: DomainStatus = {
    worker,
    sending: !subdomain ? 'off (domain not onboarded)' : subdomain.enabled ? 'ready' : 'pending DNS',
    receiving,
    imap,
    forward,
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
      if (parseObjectKey(key)) deleted++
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


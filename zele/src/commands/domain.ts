// Custom-domain mail in the user's own Cloudflare account (see cloudflare-api.ts).
//
//   zele domain setup example.com ──► Cloudflare OAuth (once per domain)
//        ──► find zone ──► R2 bucket ──► zele-domain-mail Worker ──► Email Sending ──► Email Routing
//        ──► save account hello@example.com (mail list/read/send work like any account)
//   It first stops if the domain's MX records point to another mail provider (public DNS lookup).
//
// Setup is idempotent: run it again to update the Worker after a zele upgrade,
// or on another machine to add the same domain there.
//
//   zele domain imap enable hello@example.com ──► Worker with IMAP bindings ──► zele-mail.example.com
//        ──► app password (hash in R2) ──► settings for Apple Mail, Thunderbird, phones
//   Mail apps then use the zele gateway (mail.zele.sh). Off by default. See docs/imap-gateway.md.

import { z } from 'zod'
import * as clack from '@clack/prompts'
import { colors, isAgent, type GokeExecutionContext } from 'goke'
import type { ZeleCli } from '../cli-types.js'
import {
  clearDomainSetup,
  freshCloudflareTokens,
  listCloudflareAccounts,
  listDomainSetups,
  removeCloudflareAccount,
  saveCloudflareAccount,
  saveDomainSetup,
  saveWorkerVersion,
} from '../auth.js'
import {
  BUCKET_NAME,
  GATEWAY_HOST,
  GATEWAY_IMAP_PORT,
  GATEWAY_SMTP_PORT,
  WORKER_NAME,
  checkMailProvider,
  createAppPassword,
  createCloudflare,
  deleteAppPasswords,
  deleteDomainMail,
  domainStatus,
  ensureBucket,
  ensureGatewayDomain,
  ensureRouting,
  ensureSending,
  ensureWorker,
  findZone,
  gatewayEnabled,
  listAppPasswords,
  loginCloudflare,
  normalizeForwardAddresses,
  readForward,
  removeGatewayDomain,
  removeRouting,
  workerHostname,
  writeForward,
  type CloudflareAccountTokens,
  type CloudflareTokens,
  type RoutingMode,
} from '../cloudflare-api.js'
import { createOutput, type Output } from '../output.js'
import { LOGIN_TIMEOUT_MS } from '../oauth-callback-server.js'

const DEFAULT_LOCAL_PART = 'hello'
const DOMAIN_PATTERN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

function normalizeDomain(out: Output, input: string): string {
  const domain = input.trim().toLowerCase().replace(/^@/, '').replace(/\.$/, '')
  if (!DOMAIN_PATTERN.test(domain)) out.fail(new Error(`"${input}" is not a domain name. Example: zele domain setup example.com`))
  return domain
}

function accountForDomain(domain: string) {
  return listCloudflareAccounts().find((a) => a.tokens.domain === domain) ?? null
}

/** The domain's saved login when it still works. */
async function savedLogin({ out, domain }: { out: Output; domain: string }): Promise<CloudflareTokens | null> {
  const existing = accountForDomain(domain)
  if (!existing) return null
  const tokens = await freshCloudflareTokens(existing.email)
  if (!(tokens instanceof Error)) return tokens
  out.hint(`Saved Cloudflare login for ${domain} no longer works (${tokens.message}). Signing in again.`)
  return null
}

/** Reruns setup in goke's daemon, which owns the browser login. Agents and non-TTY shells get the link and return. */
async function startSetupDaemon({ out, domain, ctx }: { out: Output; domain: string; ctx: GokeExecutionContext }) {
  const detached = isAgent || !process.stdout.isTTY
  await ctx.daemon.start({
    attach: !detached,
    waitForStartup: detached,
    startupTimeoutMs: 30_000,
    timeoutMs: LOGIN_TIMEOUT_MS,
  })
  if (detached) {
    out.hint('Domain setup is running in the background. No external process manager is needed.')
    out.hint(`After approving in the browser, check: zele domain status ${domain}`)
  }
}

/** Browser login, run inside the daemon. */
function browserLogin({ domain, ctx }: { domain: string; ctx: GokeExecutionContext }) {
  return loginCloudflare({
    domain,
    options: {
      openBrowser: !isAgent && Boolean(process.stdout.isTTY),
      showInstructions: false,
      allowManualCodeEntry: false,
      onAuthorizationUrl: (url) => {
        const publish = (line: string) => ctx.daemon.publishStartupMessage(`# ${line}\n`, { stream: 'stderr' })
        publish('Self-hosted in your Cloudflare account: setup creates a receiving Worker and an R2 mailbox. Sending uses Cloudflare directly.')
        publish('Your mail and OAuth credentials are not sent to zele servers. Credentials stay on this computer; mail is downloaded here when you read it.')
        publish('Email still travels to external senders and recipients. Any agent running zele can read its output.')
        publish('No lock-in to zele: you own the resources and raw MIME messages (.eml). You can download your mail and change providers.')
        publish('Open source: https://github.com/remorses/zele')
        publish('Review the Cloudflare permissions before authorizing. The grant can manage Workers, R2, routing and zone settings. You can revoke it in Cloudflare.')
        publish('Pick the Cloudflare account that has your domain, and approve the requested permissions to continue.')
        publish(`Open this URL to authorize: ${url}`)
        publish('After approval, your browser returns to localhost:8089. If the CLI is on another machine, open that redirect URL on the CLI machine to finish.')
        ctx.daemon.ready()
      },
    },
  })
}

/**
 * Login, then the idempotent Cloudflare steps. Returns errors instead of printing them,
 * so the caller can record a failure that a detached run cannot show.
 */
async function setupDomain({ out, ctx, domain, address, mode, receiveOnly, forward, saved }: {
  out: Output
  ctx: GokeExecutionContext
  domain: string
  address: string
  mode: RoutingMode | undefined
  receiveOnly: boolean
  /** New forward addresses, [] to turn forwarding off, undefined to keep the current ones. */
  forward: string[] | undefined
  saved: CloudflareTokens | null
}) {
  // Before login and every Cloudflare change, also on reruns: a saved account does not prove who owns the MX records.
  const mailConflict = await checkMailProvider({ domain })
  if (mailConflict instanceof Error) return mailConflict

  const tokens = saved ?? (await browserLogin({ domain, ctx }))
  if (tokens instanceof Error) return tokens
  const cf = await createCloudflare({ accessToken: tokens.accessToken })

  out.hint(`Looking up ${domain} in Cloudflare...`)
  const zone = await findZone({ cf, domain })
  if (zone instanceof Error) return zone
  if (mode === 'catch-all' && domain !== zone.zoneName) {
    return new Error(`--catch-all only works on the zone apex ${zone.zoneName}. Subdomains receive only --address: zele domain setup ${domain} --address hello`)
  }

  // Save the login now, so a later failing step can be retried without a new consent.
  const previous = accountForDomain(domain)
  if (previous && previous.email !== address) {
    const removed = await removeCloudflareAccount(previous.email)
    if (removed instanceof Error) return removed
  }
  const stored: CloudflareAccountTokens = { ...tokens, domain, accountId: zone.accountId, zoneId: zone.zoneId, zoneName: zone.zoneName }
  const savedAccount = await saveCloudflareAccount({ email: address, tokens: stored })
  if (savedAccount instanceof Error) return savedAccount

  out.hint(`Checking R2 bucket ${BUCKET_NAME}...`)
  const bucket = await ensureBucket({ cf, accountId: zone.accountId, domain })
  if (bucket instanceof Error) return bucket

  out.hint(`Deploying Worker ${WORKER_NAME}...`)
  const worker = await ensureWorker({ cf, accountId: zone.accountId, domain })
  if (worker instanceof Error) return worker
  const savedVersion = await saveWorkerVersion(address)
  if (savedVersion instanceof Error) return savedVersion

  // Before routing, so the first routed mail is already forwarded. Without a flag, show the kept list.
  if (forward) {
    out.hint(forward.length > 0 ? `Forwarding received mail to ${forward.join(', ')}...` : 'Turning forwarding off...')
    const written = await writeForward({ cf, accountId: zone.accountId, domain, addresses: forward })
    if (written instanceof Error) return written
  }
  const forwarding = forward ?? (await readForward({ cf, accountId: zone.accountId, domain }))
  if (forwarding instanceof Error) return forwarding

  out.hint('Setting up Email Sending...')
  const sending = receiveOnly ? 'skipped' : await ensureSending({ cf, zoneId: zone.zoneId, domain })
  if (sending instanceof Error) return sending

  out.hint('Setting up Email Routing...')
  const routing = await ensureRouting({ cf, zoneId: zone.zoneId, zoneName: zone.zoneName, domain, mode, address })
  if (routing instanceof Error) return routing

  return {
    domain,
    account: address,
    zone: zone.zoneName,
    bucket: `${BUCKET_NAME} (${bucket})`,
    worker: `${WORKER_NAME} (${worker})`,
    sending,
    receiving: routing.mode === 'catch-all' ? `every address @${domain} (${routing.step})` : `only ${address} (${routing.step})`,
    forward: forwarding.length > 0 ? forwarding : 'off',
  }
}

/** A full address on a domain that is set up on this machine, with a fresh Cloudflare client for it. */
async function mailboxAccess(out: Output, input: string) {
  const address = input.trim().toLowerCase()
  if (!z.email().safeParse(address).success) out.fail(new Error(`"${input}" is not an email address. Example: hello@example.com`))
  const access = await domainAccess(out, address.slice(address.lastIndexOf('@') + 1))
  return { address, ...access }
}

async function domainAccess(out: Output, domain: string) {
  const account = accountForDomain(domain)
  if (!account) out.fail(new Error(`${domain} is not set up on this machine. Run: zele domain setup ${domain}`))
  const tokens = await freshCloudflareTokens(account.email)
  if (tokens instanceof Error) out.fail(tokens)
  return { domain, email: account.email, tokens, cf: await createCloudflare({ accessToken: tokens.accessToken }) }
}

/** What a person types into a mail app. password is null when it was shown before and is not stored. */
function mailAppSettings({ address, password }: { address: string; password: string | null }) {
  return {
    email: address,
    username: address,
    password: password ?? '(the app password you saved)',
    imap: { host: GATEWAY_HOST, port: GATEWAY_IMAP_PORT, security: 'SSL/TLS' },
    smtp: { host: GATEWAY_HOST, port: GATEWAY_SMTP_PORT, security: 'SSL/TLS' },
  }
}

/** The settings as a box, for a person who copies them into Apple Mail, Thunderbird or a phone. */
export function renderSettingsCard(settings: ReturnType<typeof mailAppSettings>): string {
  const server = (kind: string, { host, port, security }: { host: string; port: number; security: string }) => `${kind}  ${host}  port ${port}  ${security}`
  const rows: Array<[label: string, value: string, paint?: (text: string) => string]> = [
    ['Email', settings.email],
    ['Username', settings.username],
    ['Password', settings.password, (text) => colors.bold(colors.cyan(text))],
    ['', ''],
    ['Incoming', server('IMAP', settings.imap)],
    ['Outgoing', server('SMTP', settings.smtp)],
  ]
  const title = 'Mail app settings'
  const labelWidth = Math.max(...rows.map(([label]) => label.length))
  const plain = rows.map(([label, value]) => (label ? `${label.padEnd(labelWidth)}   ${value}` : ''))
  const width = Math.max(title.length, ...plain.map((line) => line.length))
  const frame = (text: string, visible: string) => `${colors.dim('│')}  ${text}${' '.repeat(width - visible.length)}  ${colors.dim('│')}`
  return [
    colors.dim(`┌${'─'.repeat(width + 4)}┐`),
    frame(colors.bold(title), title),
    frame('', ''),
    ...rows.map(([label, value, paint], i) => frame(label ? `${colors.dim(label.padEnd(labelWidth))}   ${paint ? paint(value) : value}` : '', plain[i]!)),
    colors.dim(`└${'─'.repeat(width + 4)}┘`),
  ].join('\n')
}

/** A box in a terminal, YAML for scripts and agents. */
function printMailAppSettings(out: Output, { address, password }: { address: string; password: string | null }) {
  const settings = mailAppSettings({ address, password })
  if (isAgent || !process.stdout.isTTY) return out.printYaml(settings)
  out.log(renderSettingsCard(settings))
}

export function registerDomainCommands(cli: ZeleCli) {
  cli
    .command('domain setup <domain>', 'Self-host custom-domain mail in your Cloudflare account with OAuth. Creates Email Routing, Email Sending, R2 storage and a receive-only Worker. No zele.sh mail proxy. Run again to update the Worker; reruns keep the current routing mode. Requires Cloudflare DNS and R2. Stops before any change when the domain receives mail through another provider (MX records); use a subdomain then. Catch-all defaults to on at the zone apex; subdomains use only `--address`. In agent or non-TTY shells, OAuth setup returns the browser link and continues in a background daemon for up to 10 minutes. No external process manager is needed. Check completion, or the error of a failed run, with `zele domain status <domain>`')
    .section('Domains')
    .option('--address <address>', z.string().optional().describe(`Default From address for one domain-wide mailbox; local name or full address (first setup: ${DEFAULT_LOCAL_PART}, reruns keep the saved address)`))
    .option('--catch-all', 'Route every address at the zone apex to zele. Needed only to switch back from address-only routing')
    .option('--no-catch-all', 'Use address-only routing for `--address`; disable zele\'s apex catch-all, leaving other literal rules unchanged')
    .option('--receive-only', 'Skip Email Sending onboarding, not sending permissions or existing setup. Workers Free sends only to verified addresses')
    .option('--forward <address>', z.array(z.string()).describe('Also forward every received mail to this address on another domain, after storing it. Repeatable: --forward a@gmail.com --forward b@outlook.com. Replaces the current list; reruns without it keep the list. Each address must be a verified Email Routing destination address in Cloudflare'))
    .option('--no-forward', 'Stop forwarding received mail. Stored mail is not affected')
    .example('zele domain setup example.com')
    .example('zele domain setup example.com --address tommy')
    .example('zele domain setup mail.example.com --no-catch-all --address support')
    .example('zele domain setup example.com --receive-only')
    .example('zele domain setup example.com --forward me@gmail.com --forward team@outlook.com')
    .action(async (domainArg, options, ctx) => {
      const out: Output = createOutput(ctx)
      const domain = normalizeDomain(out, domainArg)
      if (options.catchAll && options.noCatchAll) out.fail(new Error('Pass either --catch-all or --no-catch-all, not both.'))
      const mode: RoutingMode | undefined = options.catchAll ? 'catch-all' : options.noCatchAll ? 'address' : undefined
      const local = (options.address ?? accountForDomain(domain)?.email ?? DEFAULT_LOCAL_PART).trim()
      const address = (local.includes('@') ? local : `${local}@${domain}`).toLowerCase()
      if (!z.email().safeParse(address).success || !address.endsWith(`@${domain}`)) {
        out.fail(new Error(`--address must be a valid email address on ${domain}. Run: zele domain setup ${domain} --address hello`))
      }

      if (options.forward?.length && options.noForward) out.fail(new Error('Pass either --forward or --no-forward, not both.'))
      const forward = options.noForward ? [] : options.forward?.length ? normalizeForwardAddresses({ domain, addresses: options.forward }) : undefined
      if (forward instanceof Error) out.fail(new Error(`--forward: ${forward.message}`))
      if (options.forward?.length && forward?.length === 0) out.fail(new Error('--forward got no address. To stop forwarding, use --no-forward.'))

      const saved = await savedLogin({ out, domain })
      if (!saved && !ctx.daemon.isDaemon) {
        // Fail before the browser login, not only inside the daemon.
        const mailConflict = await checkMailProvider({ domain })
        if (mailConflict instanceof Error) out.fail(mailConflict)
        await startSetupDaemon({ out, domain, ctx })
        return
      }

      const running = await saveDomainSetup({ domain, state: { status: 'running' } })
      if (running instanceof Error) out.fail(running)
      const result = await setupDomain({ out, ctx, domain, address, mode, receiveOnly: Boolean(options.receiveOnly), forward, saved })
      if (result instanceof Error) {
        const recorded = await saveDomainSetup({ domain, state: { status: 'failed', error: result.message } })
        if (recorded instanceof Error) out.hint(recorded.message)
        out.fail(result)
      }
      const cleared = await clearDomainSetup(domain)
      if (cleared instanceof Error) out.hint(cleared.message)

      out.printYaml(result)
      out.success(`${address} is ready`)
      out.hint(`List mail: zele mail list --account ${address}`)
      out.hint(`Send: zele mail send --account ${address} --to someone@example.com --subject Hi --body Hello`)
      if (result.sending === 'created') out.hint(`Sending DNS records can take a few minutes. Check: zele domain status ${domain}`)
      if (forward?.length) out.hint('Cloudflare forwards only to verified destination addresses. Add and verify each one in the dashboard: Email > Email Routing > Destination addresses. Until then that forward fails and the mail is only stored.')
    })

  cli
    .command('domain status [domain]', 'Check live Cloudflare Worker version, Email Sending and Email Routing for domains connected on this machine, and the error of a failed setup. Omit the domain to check all. Exits 1 while setup runs, after a failed or unfinished setup, when receiving does not work, or when no matching local account exists')
    .section('Domains')
    .example('zele domain status')
    .example('zele domain status example.com')
    .action(async (domainArg, _options, ctx) => {
      const out: Output = createOutput(ctx)
      const domain = domainArg ? normalizeDomain(out, domainArg) : null
      if (await ctx.daemon.forCommand('domain setup').isRunning()) {
        out.printYaml({ status: 'setup_in_progress' })
        out.hint('Approve the Cloudflare browser request, then run this status command again.')
        out.exit(1)
      }
      const setups = listDomainSetups().filter((s) => !domain || s.domain === domain)
      const accounts = listCloudflareAccounts().filter((a) => !domain || a.tokens.domain === domain)
      if (accounts.length === 0 && setups.length === 0) {
        out.hint(domain ? `${domain} is not set up on this machine. Run: zele domain setup ${domain}` : 'No custom domains. Run: zele domain setup <domain>')
        out.exit(1)
      }
      const lastSetup = (d: string) => {
        const setup = setups.find((s) => s.domain === d)
        if (!setup) return {}
        out.hint(`Run setup again: zele domain setup ${d}`)
        return { last_setup: setup.status === 'failed' ? `failed: ${setup.error}` : 'not completed (still running in another terminal, or stopped before it finished)' }
      }
      const reports: Record<string, unknown>[] = []
      let healthy = setups.length === 0
      for (const setup of setups) {
        if (!accounts.some((a) => a.tokens.domain === setup.domain)) reports.push({ domain: setup.domain, ...lastSetup(setup.domain) })
      }
      for (const account of accounts) {
        const tokens = await freshCloudflareTokens(account.email)
        const status = tokens instanceof Error
          ? tokens
          : await domainStatus({ cf: await createCloudflare({ accessToken: tokens.accessToken }), accountId: tokens.accountId, zoneId: tokens.zoneId, zoneName: tokens.zoneName ?? account.tokens.domain, domain: account.tokens.domain, address: account.email })
        // Keep last_setup visible: a failed setup often leaves resources that the live lookup cannot read.
        if (status instanceof Error) {
          reports.push({ domain: account.tokens.domain, account: account.email, status_error: status.message, ...lastSetup(account.tokens.domain) })
          healthy = false
          continue
        }
        reports.push({ domain: account.tokens.domain, account: account.email, ...status, ...lastSetup(account.tokens.domain) })
        const broken = status.worker === 'missing' || status.receiving.startsWith('off')
        if (broken) healthy = false
        // Setup reruns keep the routing mode, but onboard Email Sending unless --receive-only.
        const setup = `zele domain setup ${account.tokens.domain}`
        const receiveOnly = !broken && status.sending.startsWith('off')
        // Another machine may have updated the Worker: remember the live version so mail commands stop warning.
        if (status.worker.includes('up to date')) {
          const saved = await saveWorkerVersion(account.email)
          if (saved instanceof Error) out.hint(saved.message)
        }
        if (status.worker !== 'missing' && !status.worker.includes('up to date')) out.hint(`Update the Worker: ${setup}${receiveOnly ? ' --receive-only' : ''}`)
        if (broken) out.hint(`Repair: ${setup}`)
        if (receiveOnly) out.hint(`Sending is off. Turn it on with: ${setup}`)
      }
      if (reports.length === 1) out.printYaml(reports[0])
      else out.printList(reports, { summary: `${reports.length} domains` })
      if (!healthy) out.exit(1)
    })

  cli
    .command('domain list', 'List custom domains set up on this machine')
    .section('Domains')
    .example('zele domain list')
    .action(async (_options, ctx) => {
      const out: Output = createOutput(ctx)
      const accounts = listCloudflareAccounts()
      if (accounts.length === 0) {
        out.hint('No custom domains. Run: zele domain setup <domain>')
        return
      }
      out.printList(accounts.map((a) => ({ domain: a.tokens.domain, account: a.email, cloudflare_account: a.tokens.accountId })), {
        summary: `${accounts.length} domain(s)`,
      })
    })

  cli
    .command('domain remove <domain>', 'Remove zele routing for the domain on Cloudflare and its local account. Affects receiving on every machine. Keep stored mail unless `--delete-mail`. Worker, bucket, DNS, Email Sending and OAuth grants remain')
    .section('Domains')
    .option('--delete-mail', 'Permanently delete this domain\'s messages in every R2 folder, including Sent. Keep the shared bucket and other domains')
    .option('--force', 'Skip confirmation')
    .example('zele domain remove example.com --force')
    .example('zele domain remove example.com --delete-mail --force')
    .action(async (domainArg, options, ctx) => {
      const out: Output = createOutput(ctx)
      const domain = normalizeDomain(out, domainArg)
      const account = accountForDomain(domain)
      if (!account) out.fail(new Error(`${domain} is not set up on this machine. See: zele domain list`))
      if (!options.force) {
        if (isAgent || !process.stdin.isTTY) out.fail(new Error(`Use --force to remove non-interactively: zele domain remove ${domain} --force`))
        const confirmed = await clack.confirm({
          message: options.deleteMail ? `Stop mail for ${domain} and delete all its stored mail?` : `Stop mail for ${domain}? Stored mail stays in R2.`,
          initialValue: false,
        })
        if (clack.isCancel(confirmed) || !confirmed) return
      }
      const tokens = await freshCloudflareTokens(account.email)
      if (tokens instanceof Error) out.fail(tokens)
      const cf = await createCloudflare({ accessToken: tokens.accessToken })
      const rules = await removeRouting({ cf, zoneId: tokens.zoneId, zoneName: tokens.zoneName ?? domain, domain })
      if (rules instanceof Error) out.fail(rules)
      // Mail app access goes with the domain, before the local account: an app password that stays in R2
      // still opens the mailbox through another domain of the same Worker, and only this account can delete it.
      const gateway = await removeGatewayDomain({ cf, accountId: tokens.accountId, domain })
      if (gateway instanceof Error) out.fail(gateway)
      const passwords = await deleteAppPasswords({ cf, accountId: tokens.accountId, domain })
      if (passwords instanceof Error) out.fail(passwords)
      // Or a later setup of the domain would quietly forward to the old addresses again.
      const forward = await writeForward({ cf, accountId: tokens.accountId, domain, addresses: [] })
      if (forward instanceof Error) out.fail(forward)
      const deleted = options.deleteMail ? await deleteDomainMail({ cf, accountId: tokens.accountId, domain }) : 0
      if (deleted instanceof Error) out.fail(deleted)
      const removed = await removeCloudflareAccount(account.email)
      if (removed instanceof Error) out.fail(removed)
      const cleared = await clearDomainSetup(domain)
      if (cleared instanceof Error) out.fail(cleared)
      out.printYaml({ domain, routing_rules_removed: rules, messages_deleted: deleted })
      out.success(`Removed ${domain}`)
      out.hint('The Worker, the bucket, Email Sending and the MX records stay. Remove them in the Cloudflare dashboard if no other domain uses them.')
    })

  cli
    .command('domain imap enable <address>', 'Turn on IMAP and SMTP for one address of a custom domain, so Apple Mail, Thunderbird or a phone can read and send its mail. Adds an API to your `zele-domain-mail` Worker at `zele-mail.<domain>` and prints an app password with the settings to type into the mail app. Mail apps connect to the zele gateway, which forwards to your Worker and stores nothing; your mail stays in your Cloudflare account. Off until you run this. Run it for each address; the password is shown once')
    .section('Domains')
    .option('--name <name>', z.string().optional().describe('Label for the app password, like the device that uses it (default: mail app)'))
    .example('zele domain imap enable hello@example.com')
    .example('zele domain imap enable hello@example.com --name iphone')
    .action(async (addressArg, options, ctx) => {
      const out: Output = createOutput(ctx)
      const { address, domain, email, tokens, cf } = await mailboxAccess(out, addressArg)
      out.hint(`Mail apps will connect to the zele gateway (${GATEWAY_HOST}). It forwards IMAP and SMTP to your Worker and stores nothing.`)
      out.hint('Your mail and the app password pass through the gateway in memory. Mail stays in your Cloudflare account.')

      out.hint(`Updating Worker ${WORKER_NAME}...`)
      const worker = await ensureWorker({ cf, accountId: tokens.accountId, domain, imap: true })
      if (worker instanceof Error) out.fail(worker)
      const savedVersion = await saveWorkerVersion(email)
      if (savedVersion instanceof Error) out.hint(savedVersion.message)
      out.hint(`Connecting ${workerHostname(domain)} to the Worker...`)
      const gateway = await ensureGatewayDomain({ cf, accountId: tokens.accountId, zoneId: tokens.zoneId, domain })
      if (gateway instanceof Error) out.fail(gateway)

      const existing = await listAppPasswords({ cf, accountId: tokens.accountId, domain })
      if (existing instanceof Error) out.fail(existing)
      if (existing.some((password) => password.address === address)) {
        printMailAppSettings(out, { address, password: null })
        out.success(`IMAP and SMTP are already on for ${address}`)
        out.hint(`For another device, create one more password: zele domain password create ${address}`)
        return
      }
      const created = await createAppPassword({ cf, accountId: tokens.accountId, domain, address, name: options.name ?? 'mail app' })
      if (created instanceof Error) out.fail(created)
      printMailAppSettings(out, { address, password: created.password })
      out.success(`IMAP and SMTP are on for ${address}`)
      out.hint('The password is shown only now. Save it in the mail app or a password manager.')
      out.hint('In the mail app, add an "Other" or IMAP account with manual setup, and use the address as username for both servers.')
      if (gateway === 'created') out.hint(`${workerHostname(domain)} can take a minute to answer the first time.`)
      out.hint(`Turn off: zele domain imap disable ${domain}`)
    })

  cli
    .command('domain imap disable <domain>', 'Turn off IMAP and SMTP for a custom domain: remove the `zele-mail.<domain>` URL of the Worker and delete every app password of the domain. Mail apps stop working. Stored mail and the CLI are not affected')
    .section('Domains')
    .option('--force', 'Skip confirmation')
    .example('zele domain imap disable example.com --force')
    .action(async (domainArg, options, ctx) => {
      const out: Output = createOutput(ctx)
      const { domain, tokens, cf } = await domainAccess(out, normalizeDomain(out, domainArg))
      if (!options.force) {
        if (isAgent || !process.stdin.isTTY) out.fail(new Error(`Use --force to turn off non-interactively: zele domain imap disable ${domain} --force`))
        const confirmed = await clack.confirm({ message: `Turn off IMAP and SMTP for ${domain}? Mail apps stop working.`, initialValue: false })
        if (clack.isCancel(confirmed) || !confirmed) return
      }
      const removed = await removeGatewayDomain({ cf, accountId: tokens.accountId, domain })
      if (removed instanceof Error) out.fail(removed)
      const passwords = await deleteAppPasswords({ cf, accountId: tokens.accountId, domain })
      if (passwords instanceof Error) out.fail(passwords)
      out.printYaml({ domain, gateway_url_removed: removed, app_passwords_deleted: passwords.length })
      out.success(`IMAP and SMTP are off for ${domain}`)
    })

  cli
    .command('domain password create <address>', 'Create one more app password for an address, for another mail app or device. IMAP must be on (`zele domain imap enable`). The password is shown once')
    .section('Domains')
    .option('--name <name>', z.string().optional().describe('Label for the app password, like the device that uses it (default: mail app)'))
    .example('zele domain password create hello@example.com --name laptop')
    .action(async (addressArg, options, ctx) => {
      const out: Output = createOutput(ctx)
      const { address, domain, tokens, cf } = await mailboxAccess(out, addressArg)
      const enabled = await gatewayEnabled({ cf, accountId: tokens.accountId, domain })
      if (enabled instanceof Error) out.fail(enabled)
      if (!enabled) out.fail(new Error(`IMAP is off for ${domain}. Turn it on first: zele domain imap enable ${address}`))
      const created = await createAppPassword({ cf, accountId: tokens.accountId, domain, address, name: options.name ?? 'mail app' })
      if (created instanceof Error) out.fail(created)
      printMailAppSettings(out, { address, password: created.password })
      out.success(`Created app password ${created.id} for ${address}`)
      out.hint('The password is shown only now. Save it in the mail app or a password manager.')
    })

  cli
    .command('domain password list [domain]', 'List the app passwords mail apps use (ID, address, label, creation date). The passwords themselves are never stored. Omit the domain to list all')
    .section('Domains')
    .example('zele domain password list')
    .example('zele domain password list example.com')
    .action(async (domainArg, _options, ctx) => {
      const out: Output = createOutput(ctx)
      const wanted = domainArg ? normalizeDomain(out, domainArg) : null
      const domains = listCloudflareAccounts().map((a) => a.tokens.domain).filter((d) => !wanted || d === wanted)
      if (domains.length === 0) out.fail(new Error(wanted ? `${wanted} is not set up on this machine. See: zele domain list` : 'No custom domains. Run: zele domain setup <domain>'))
      const items: Record<string, unknown>[] = []
      for (const domain of domains) {
        const { tokens, cf } = await domainAccess(out, domain)
        const passwords = await listAppPasswords({ cf, accountId: tokens.accountId, domain })
        if (passwords instanceof Error) out.fail(passwords)
        items.push(...passwords)
      }
      out.printList(items, { summary: `${items.length} app password(s)` })
      if (items.length === 0) out.hint('Create one: zele domain imap enable <address>')
    })

  cli
    .command('domain password delete [...ids]', 'Revoke app passwords by ID (see `zele domain password list`). The mail apps that use them stop working within a minute')
    .section('Domains')
    .example('zele domain password delete k7qw93fd')
    .action(async (ids, _options, ctx) => {
      const out: Output = createOutput(ctx)
      if (ids.length === 0) out.fail(new Error('Pass at least one app password ID. See: zele domain password list'))
      const deleted: Record<string, unknown>[] = []
      for (const domain of listCloudflareAccounts().map((a) => a.tokens.domain)) {
        const { tokens, cf } = await domainAccess(out, domain)
        const removed = await deleteAppPasswords({ cf, accountId: tokens.accountId, domain, ids })
        if (removed instanceof Error) out.fail(removed)
        deleted.push(...removed)
      }
      const missing = ids.filter((id) => !deleted.some((password) => password.id === id))
      if (missing.length > 0) out.hint(`No app password with ID: ${missing.join(', ')}`)
      out.printList(deleted, { summary: `Deleted ${deleted.length} app password(s)` })
      if (deleted.length === 0) out.exit(1)
    })
}

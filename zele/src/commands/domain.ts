// Custom-domain mail in the user's own Cloudflare account (see cloudflare-api.ts).
//
//   zele domain setup example.com ──► Cloudflare OAuth (once per domain)
//        ──► find zone ──► R2 bucket ──► zele-domain-mail Worker ──► Email Sending ──► Email Routing
//        ──► save account hello@example.com (mail list/read/send work like any account)
//   It first stops if the domain's MX records point to another mail provider (public DNS lookup).
//
// Setup is idempotent: run it again to update the Worker after a zele upgrade,
// or on another machine to add the same domain there.

import { z } from 'zod'
import * as clack from '@clack/prompts'
import { isAgent, type GokeExecutionContext } from 'goke'
import type { ZeleCli } from '../cli-types.js'
import {
  clearDomainSetup,
  freshCloudflareTokens,
  listCloudflareAccounts,
  listDomainSetups,
  removeCloudflareAccount,
  saveCloudflareAccount,
  saveDomainSetup,
} from '../auth.js'
import {
  BUCKET_NAME,
  WORKER_NAME,
  checkMailProvider,
  createCloudflare,
  deleteDomainMail,
  domainStatus,
  ensureBucket,
  ensureRouting,
  ensureSending,
  ensureWorker,
  findZone,
  loginCloudflare,
  removeRouting,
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
async function setupDomain({ out, ctx, domain, address, mode, receiveOnly, saved }: {
  out: Output
  ctx: GokeExecutionContext
  domain: string
  address: string
  mode: RoutingMode | undefined
  receiveOnly: boolean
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
  }
}

export function registerDomainCommands(cli: ZeleCli) {
  cli
    .command('domain setup <domain>', 'Self-host custom-domain mail in your Cloudflare account with OAuth. Creates Email Routing, Email Sending, R2 storage and a receive-only Worker. No zele.sh mail proxy. Run again to update the Worker; reruns keep the current routing mode. Requires Cloudflare DNS and R2. Stops before any change when the domain receives mail through another provider (MX records); use a subdomain then. Catch-all defaults to on at the zone apex; subdomains use only `--address`. In agent or non-TTY shells, OAuth setup returns the browser link and continues in a background daemon for up to 10 minutes. No external process manager is needed. Check completion, or the error of a failed run, with `zele domain status <domain>`')
    .section('Domains')
    .option('--address <address>', z.string().optional().describe(`Default From address for one domain-wide mailbox; local name or full address (first setup: ${DEFAULT_LOCAL_PART}, reruns keep the saved address)`))
    .option('--catch-all', 'Route every address at the zone apex to zele. Needed only to switch back from address-only routing')
    .option('--no-catch-all', 'Use address-only routing for `--address`; disable zele\'s apex catch-all, leaving other literal rules unchanged')
    .option('--receive-only', 'Skip Email Sending onboarding, not sending permissions or existing setup. Workers Free sends only to verified addresses')
    .example('zele domain setup example.com')
    .example('zele domain setup example.com --address tommy')
    .example('zele domain setup mail.example.com --no-catch-all --address support')
    .example('zele domain setup example.com --receive-only')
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
      const result = await setupDomain({ out, ctx, domain, address, mode, receiveOnly: Boolean(options.receiveOnly), saved })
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
}

// Auth commands: login, login icloud, login imap, login microsoft, login zele, logout, logout zele, whoami.
// Manages authentication for zele (Google OAuth, Microsoft OAuth, IMAP/SMTP, zele.sh).
// Supports multiple accounts: login adds accounts, logout removes one.

import type { ZeleCli } from '../cli-types.js'
import fs from 'node:fs'
import { z } from 'zod'
import * as errore from 'errore'
import { isAgent, type GokeExecutionContext } from 'goke'
import * as clack from '@clack/prompts'
import { accountSelector, login, loginIcloud, loginImap, loginMicrosoft, logout, listAccounts, getAuthStatuses, getZeleShSession, listZeleShAccounts, removeZeleShSession } from '../auth.js'
import { runZeleLogin } from './inbox.js'
import { resolveZeleApiUrl } from '../zele-sh-client.js'
import { closeDb } from '../db.js'
import { createOutput, type Output } from '../output.js'
import { LOGIN_TIMEOUT_MS, type BrowserAuthOptions } from '../oauth-callback-server.js'

const APPLE_ACCOUNT_URL = 'https://account.apple.com/'
const ICLOUD_EMAIL = z.string().trim().email()

async function runIcloudLogin(out: Output, options: { email?: string; password?: string }) {
  const interactive = !isAgent && process.stdin.isTTY
  out.hint(`Create an app-specific password at ${APPLE_ACCOUNT_URL}`)
  out.hint('Open Sign-In and Security > App-Specific Passwords > Generate an app-specific password. Two-factor authentication is required.')

  let email = options.email?.trim()
  if (email && !ICLOUD_EMAIL.safeParse(email).success) {
    out.fail(new Error('Enter a valid iCloud email address. Run: zele login icloud --email you@icloud.com'))
  }
  if (!email) {
    if (!interactive) out.fail(new Error('Missing --email. Run: zele login icloud --email you@icloud.com --password <app-specific-password>'))
    const value = await clack.text({
      message: 'iCloud email address',
      placeholder: 'you@icloud.com',
      validate: (value) => ICLOUD_EMAIL.safeParse(value?.trim()).success ? undefined : 'Enter a valid email address',
    })
    if (clack.isCancel(value)) return
    email = value.trim()
  }

  let password = options.password?.trim()
  if (!password) {
    if (!interactive) out.fail(new Error('Missing --password. Run: zele login icloud --email you@icloud.com --password <app-specific-password>'))
    const value = await clack.password({
      message: 'App-specific password (not your Apple Account password)',
      validate: (value) => value?.trim() ? undefined : 'Enter your app-specific password',
    })
    if (clack.isCancel(value)) return
    password = value.trim()
  }

  out.hint('Testing iCloud Calendar, IMAP, and SMTP connections...')
  const result = await loginIcloud({
    email,
    password,
    signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS),
  })
  if (result instanceof Error) out.fail(result)
  out.success(`Authenticated ${result.email} (iCloud Mail + Calendar)`)
  await closeDb()
}

async function runBrowserOAuth(
  ctx: GokeExecutionContext,
  run: (options?: BrowserAuthOptions) => Promise<{ email: string } | Error>,
) {
  const out: Output = createOutput(ctx)
  const execute = async (options?: BrowserAuthOptions) => {
    const result = await run(options)
    if (result instanceof Error) out.fail(result)
    out.success(`Authenticated as ${result.email}`)
    await closeDb()
  }

  if (ctx.daemon.isDaemon) {
    await execute({
      openBrowser: false,
      allowManualCodeEntry: false,
      showInstructions: false,
      onAuthorizationUrl: (url, confirmCode) => {
        const check = confirmCode ? `Check that the browser shows code ${confirmCode} before you continue to Google.\n` : ''
        ctx.daemon.publishStartupMessage(`Open this URL to authorize:\n${url}\n${check}`, { stream: 'stderr' })
        ctx.daemon.ready()
      },
    })
    return
  }

  if (isAgent || !process.stdout.isTTY) {
    await ctx.daemon.start({
      timeoutMs: LOGIN_TIMEOUT_MS,
      waitForStartup: true,
      startupTimeoutMs: 30_000,
    })
    out.hint('Login running in background.')
    out.hint('After approving in the browser, verify with: zele whoami')
    return
  }

  await execute()
}

export function registerAuthCommands(cli: ZeleCli) {
  cli
    .command('login', 'Authenticate with Google, Outlook, iCloud, IMAP/SMTP, or zele.sh')
    .option(
      '--method [method]',
      z.enum(['google', 'imap', 'microsoft', 'icloud', 'zele']).optional().describe('Authentication method (google, microsoft, icloud, imap, zele)'),
    )
    .example('zele login --method google')
    .example('zele login --method microsoft')
    .example('zele login icloud')
    .example('zele login --method zele')
    .example('zele login imap')
    .action(async (options, ctx) => {
      const out: Output = createOutput(ctx)
      let method = options.method

      if (!method) {
        if (isAgent || !process.stdin.isTTY) {
          out.error('Run non-interactively with: zele login --method google|imap|microsoft|icloud|zele')
          out.exit(1)
        }

        const choice = await clack.select({
          message: 'Choose authentication method',
          options: [
            { value: 'google', label: 'Google', hint: 'opens browser for OAuth' },
            { value: 'microsoft', label: 'Outlook / Hotmail', hint: 'opens browser for Microsoft OAuth' },
            { value: 'icloud', label: 'iCloud Mail + Calendar', hint: 'email and app-specific password' },
            { value: 'zele', label: 'zele.sh inbox', hint: 'free permanent @zele.sh address, owned by your Gmail' },
            { value: 'imap', label: 'Other', hint: 'IMAP/SMTP with password' },
          ],
        })

        if (clack.isCancel(choice)) {
          out.hint('Cancelled')
          out.exit(0)
        }

        method = choice
      }

      if (method === 'imap') {
        out.hint('Run: zele login imap')
        out.hint('It will guide you through setup interactively, or pass all flags for non-interactive use.')
        return
      }

      if (method === 'icloud') {
        await runIcloudLogin(out, {})
        return
      }

      if (method === 'microsoft') {
        await runBrowserOAuth(ctx, (authOptions) => loginMicrosoft(authOptions))
        return
      }

      if (method === 'zele') {
        await runZeleLogin(out, {})
        return
      }

      await runBrowserOAuth(ctx, (authOptions) => login(authOptions))
    })

  cli
    .command('login icloud', 'Add iCloud Mail and Calendar with your email and an app-specific password')
    .option('--email [email]', ICLOUD_EMAIL.optional().describe('iCloud Mail email address'))
    .option('--password [password]', z.string().optional().describe(`App-specific password from ${APPLE_ACCOUNT_URL}`))
    .example('zele login icloud')
    .example('zele login icloud --email you@icloud.com --password "xxxx-xxxx-xxxx-xxxx"')
    .action(async (options, ctx) => {
      const out: Output = createOutput(ctx)
      await runIcloudLogin(out, options)
    })

  cli
    .command('login imap', 'Add an IMAP/SMTP email account')
    .example('zele login imap --email you@fastmail.com --imap-host imap.fastmail.com --password "pwd"')
    .option('--email [email]', z.string().optional().describe('Email address'))
    .option('--imap-host [imapHost]', z.string().optional().describe('IMAP server hostname'))
    .option('--imap-port [imapPort]', z.string().optional().describe('IMAP server port (default: 993)'))
    .option('--smtp-host [smtpHost]', z.string().optional().describe('SMTP server hostname (optional, enables sending)'))
    .option('--smtp-port [smtpPort]', z.string().optional().describe('SMTP server port (default: 465)'))
    .option('--password [password]', z.string().optional().describe('Password (shared for IMAP and SMTP unless overridden)'))
    .option('--imap-user [imapUser]', z.string().optional().describe('IMAP username (defaults to --email)'))
    .option('--imap-password [imapPassword]', z.string().optional().describe('IMAP password (overrides --password)'))
    .option('--smtp-user [smtpUser]', z.string().optional().describe('SMTP username (defaults to --email)'))
    .option('--smtp-password [smtpPassword]', z.string().optional().describe('SMTP password (overrides --password)'))
    .option('--smtp-tls', 'Force implicit TLS for SMTP (default: only on port 465; use for Proton Bridge SSL)')
    .option('--ca [ca]', z.string().optional().describe('Path to a PEM CA cert to trust (e.g. Proton Bridge cert.pem)'))
    .option('--insecure', 'Skip TLS certificate verification (unsafe; prefer --ca)')
    .option('--no-tls', 'Disable implicit TLS for IMAP; STARTTLS is attempted when advertised')
    .action(async (options, ctx) => {
      const out: Output = createOutput(ctx)
      const interactive = !isAgent && process.stdin.isTTY

      // --- email ---
      let email = options.email
      if (!email) {
        if (!interactive) {
          out.error('Missing --email. Usage: zele login imap --email you@example.com --imap-host imap.example.com --password "pwd"')
          out.exit(1)
        }
        const v = await clack.text({
          message: 'Email address',
          placeholder: 'you@example.com',
          validate: (value) => value?.trim() ? undefined : 'Email address is required',
        })
        if (clack.isCancel(v)) out.exit(0)
        email = v
      }

      // --- provider preset ---
      let imapHost = options.imapHost
      let imapPort = options.imapPort
      let smtpHost = options.smtpHost
      let smtpPort = options.smtpPort

      if (!imapHost && interactive) {
        const provider = await clack.select({
          message: 'Email provider',
          options: [
            { value: 'fastmail', label: 'Fastmail', hint: 'imap.fastmail.com' },
            { value: 'gmail', label: 'Gmail', hint: 'imap.gmail.com (app password required)' },
            { value: 'icloud', label: 'iCloud Mail + Calendar', hint: 'app-specific password required' },
            { value: 'outlook', label: 'Outlook / Hotmail', hint: 'use zele login microsoft (password IMAP is disabled)' },
            { value: 'custom', label: 'Custom', hint: 'enter IMAP/SMTP hosts manually' },
          ],
        })
        if (clack.isCancel(provider)) out.exit(0)

        if (provider === 'icloud') {
          await runIcloudLogin(out, { email, password: options.imapPassword ?? options.password })
          return
        }

        if (provider === 'outlook') {
          out.hint('Outlook password IMAP is disabled. Starting Microsoft OAuth...')
          const result = await loginMicrosoft({ email })
          if (result instanceof Error) out.fail(result)
          out.success(`Authenticated as ${result.email}`)
          await closeDb()
          out.exit(0)
        }

        const presets = {
          fastmail: { imapHost: 'imap.fastmail.com', imapPort: '993', smtpHost: 'smtp.fastmail.com', smtpPort: '465' },
          gmail: { imapHost: 'imap.gmail.com', imapPort: '993', smtpHost: 'smtp.gmail.com', smtpPort: '465' },
        }

        if (provider !== 'custom') {
          const preset = presets[provider]!
          imapHost = preset.imapHost
          imapPort = preset.imapPort
          smtpHost = preset.smtpHost
          smtpPort = preset.smtpPort
        } else {
          const ih = await clack.text({
            message: 'IMAP hostname',
            placeholder: 'imap.example.com',
            validate: (value) => value?.trim() ? undefined : 'IMAP hostname is required',
          })
          if (clack.isCancel(ih)) out.exit(0)
          imapHost = ih

          const ip = await clack.text({
            message: 'IMAP port',
            defaultValue: '993',
            validate: (value) => {
              const n = Number(value)
              return Number.isInteger(n) && n > 0 ? undefined : 'Must be a positive integer'
            },
          })
          if (clack.isCancel(ip)) out.exit(0)
          imapPort = ip

          const sh = await clack.text({ message: 'SMTP hostname (leave empty for read-only)', placeholder: 'smtp.example.com' })
          if (clack.isCancel(sh)) out.exit(0)
          smtpHost = sh || undefined

          if (smtpHost) {
            const sp = await clack.text({
              message: 'SMTP port',
              defaultValue: '465',
              validate: (value) => {
                const n = Number(value)
                return Number.isInteger(n) && n > 0 ? undefined : 'Must be a positive integer'
              },
            })
            if (clack.isCancel(sp)) out.exit(0)
            smtpPort = sp
          }
        }
      }

      if (!imapHost) {
        if (!interactive) {
          out.error('Missing --imap-host. Usage: zele login imap --email you@example.com --imap-host imap.example.com --password "pwd"')
          out.exit(1)
        }
      }

      // --- password ---
      let password = options.password
      if (!password && !options.imapPassword) {
        if (!interactive) {
          out.error('Missing --password. Usage: zele login imap --email you@example.com --imap-host imap.example.com --password "pwd"')
          out.exit(1)
        }
        const v = await clack.password({
          message: 'App password',
          validate: (value) => value?.trim() ? undefined : 'Password is required',
        })
        if (clack.isCancel(v)) out.exit(0)
        password = v
      }

      let ca: string | undefined
      if (options.ca) {
        const caPath = options.ca
        const caResult = errore.try({
          try: () => fs.readFileSync(caPath, 'utf8'),
          catch: (err) => new Error(`Failed to read --ca file: ${caPath}`, { cause: err }),
        })
        if (caResult instanceof Error) out.fail(caResult)
        ca = caResult
      }

      out.hint('Testing IMAP connection...')

      const result = await loginImap({
        signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS),
        email,
        imapHost: imapHost!,
        imapPort: imapPort ? Number(imapPort) : undefined,
        smtpHost,
        smtpPort: smtpPort ? Number(smtpPort) : undefined,
        password,
        imapUser: options.imapUser,
        imapPassword: options.imapPassword,
        smtpUser: options.smtpUser,
        smtpPassword: options.smtpPassword,
        tls: options.noTls !== true,
        smtpTls: options.smtpTls,
        ca,
        insecure: options.insecure,
      })
      if (result instanceof Error) out.fail(result)

      const caps = smtpHost ? 'IMAP + SMTP' : 'IMAP only'
      out.success(`Authenticated ${result.email} (${caps})`)
      await closeDb()
      out.exit(0)
    })

  cli
    .command('login microsoft', 'Add an Outlook / Hotmail / Microsoft 365 account via OAuth')
    .option('--email [email]', z.string().optional().describe('Email address (login hint)'))
    .example('zele login microsoft')
    .example('zele login microsoft --email you@outlook.com')
    .action(async (options, ctx) => {
      const out: Output = createOutput(ctx)
      await runBrowserOAuth(ctx, (authOptions) => loginMicrosoft({ ...authOptions, email: options.email }))
    })

  cli
    .command(
      'login zele',
      'Sign in to zele.sh and add your receive-only @zele.sh inboxes. The owner must be a @gmail.com address: a code is emailed to it and read automatically when that Gmail is already a zele account',
    )
    .option('--owner [email]', z.string().optional().describe('Your @gmail.com address that owns the inboxes (pick one of your zele Gmail accounts so the code is read automatically)'))
    .option('--code [code]', z.string().optional().describe('Sign-in code from the zele.sh email (skips auto-read)'))
    .option('--name [name]', z.string().optional().describe('Also create name@zele.sh after sign-in'))
    .option('--api-url [apiUrl]', z.string().optional().describe('zele.sh server URL (default: https://zele.sh, env: ZELE_API_URL)'))
    .example('zele login zele')
    .example('zele login zele --owner you@gmail.com')
    .example('zele login zele --owner you@gmail.com --name tommy')
    .example('zele login zele --owner you@gmail.com --code 482913')
    .action(async (options, ctx) => {
      const out: Output = createOutput(ctx)
      await runZeleLogin(out, options)
    })

  cli
    .command('logout zele', 'Sign out of zele.sh and remove all @zele.sh accounts from this machine. Inboxes and mail stay on the server')
    .option('--force', 'Skip confirmation')
    .option('--api-url [apiUrl]', z.string().optional().describe('zele.sh server URL (default: https://zele.sh, env: ZELE_API_URL)'))
    .action(async (options, ctx) => {
      const out: Output = createOutput(ctx)
      const apiUrl = resolveZeleApiUrl(options.apiUrl)
      const session = getZeleShSession(apiUrl)
      if (!session) {
        out.hint(`Not signed in to ${apiUrl}`)
        return
      }
      const inboxes = listZeleShAccounts(apiUrl)
      if (!options.force) {
        if (isAgent || !process.stdin.isTTY) {
          out.error('Use --force to logout non-interactively: zele logout zele --force')
          out.exit(1)
        }
        const confirmed = await clack.confirm({
          message: `Sign out ${session.ownerEmail} and remove ${inboxes.length} @zele.sh account(s) from this machine?`,
          initialValue: false,
        })
        if (clack.isCancel(confirmed) || !confirmed) return
      }
      const removed = await removeZeleShSession(apiUrl)
      if (removed instanceof Error) out.fail(removed)
      out.success(`Signed out of zele.sh (${session.ownerEmail}), removed ${inboxes.length} inbox account(s)`)
    })

  cli
    .command('logout [email]', 'Remove stored credentials for an account')
    .option('--force', 'Skip confirmation')
    .action(async (email, options, ctx) => {
      const out: Output = createOutput(ctx)
      const accounts = await listAccounts()

      if (accounts.length === 0) {
        out.hint('No accounts currently authenticated')
        return
      }

      const emails = [...new Set(accounts.map((a) => a.email))]

      // If no email specified and multiple accounts: prompt or error
      if (!email && emails.length > 1) {
        if (isAgent || !process.stdin.isTTY) {
          out.error('Multiple accounts logged in. Specify which to remove:')
          for (const e of emails) {
            ctx.console.error(`  ${e}`)
          }
          out.exit(1)
        }

        const choice = await clack.select({
          message: 'Which account to remove?',
          options: emails.map((e) => ({ value: e, label: e })),
        })
        if (clack.isCancel(choice)) {
          out.hint('Cancelled')
          return
        }
        email = choice
      }

      // If no email and only one account, use that one
      const targetEmail = email ?? emails[0]!

      if (!emails.includes(targetEmail)) {
        out.error(`Account not found: ${targetEmail}`)
        out.hint(`Logged in accounts: ${emails.join(', ')}`)
        out.exit(1)
      }

      if (!options.force) {
        if (isAgent || !process.stdin.isTTY) {
          out.error('Use --force to logout non-interactively')
          out.exit(1)
        }

        const confirmed = await clack.confirm({
          message: `Remove credentials for ${targetEmail}?`,
          initialValue: false,
        })

        if (clack.isCancel(confirmed) || !confirmed) {
          out.hint('Cancelled')
          return
        }
      }

      const logoutResult = await logout(targetEmail)
      if (logoutResult instanceof Error) out.fail(logoutResult)
      out.success(`Credentials removed for ${targetEmail}`)
    })

  cli
    .command('whoami', 'Show authenticated accounts')
    .action(async (_options, ctx) => {
      const out: Output = createOutput(ctx)
      const statuses = await getAuthStatuses()

      if (statuses.length === 0) {
        out.hint('Not authenticated. Run: zele login')
        return
      }

      out.printList(
        statuses.map((s) => ({
          id: accountSelector(s),
          email: s.email,
          type: s.accountType,
          capabilities: s.capabilities.join(', '),
          ...(s.owner ? { owner: s.owner } : {}),
          status: 'Authenticated',
          expires: s.expiresAt?.toISOString(),
        })),
        { summary: `${statuses.length} account(s)` },
      )
    })
}

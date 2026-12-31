this project uses bun as package manager. the cli should support both bun and node. so use node apis. 

the TUI (the root command) is only supported in bun. our bin file tries to use bun to run the cli if available

Decisions: `plans/decisions/`. Search them before designing or refactoring.

## architecture

- `zele/src/cli.ts` registers command modules; commands own CLI input/output.
- `login icloud` collects an email and app-specific password. `loginIcloud` in `auth.ts` configures IMAP, SMTP, and CalDAV; all three are validated before saving one account. CalDAV credentials live in `Account.tokens`, and `calendar` capability enables calendar commands independently of the mail transport.
- Account selectors accept an email or the exact `email#appId` ID printed by `whoami`. Both mail and calendar factories use the same selector function so two providers can share an email.
- Expanded CalDAV occurrences have distinct IDs and expose `series_id`. Occurrence writes and recurring-series time changes return `UnsupportedError`; never apply them to the series by accident.
- Mail clients (`gmail-client.ts`, `imap-smtp-client.ts`, `cloudflare-client.ts`, `zele-sh-client.ts`) own provider API calls, caching and watch positions. `listArrivals({ folder, position, query, limit })` returns new mail after a provider position, oldest first: Gmail history id (a live one, never the 24-hour profile cache; an expired id is a `gap`), IMAP `<uidvalidity>:<uid>` (new UIDVALIDITY is a `gap`), custom domain `<newest ms>.<stamps in the last 60 s>` (late Worker writes), zele.sh `<ULIDs in the last 60 s>` (the server makes the ULID before a slow upload). A start read (`after: null`) fails when any source fails, so a cursor never misses a source; `limit` counts events of all sources together (MCP `maxEvents`).
- Own domain (`zele domain setup`, `commands/domain.ts`): `cloudflare-api.ts` owns Cloudflare OAuth (PKCE public client, fixed redirect `localhost:8089`, minimum scopes), the `cloudflare` SDK boundary (`cfCall`) and idempotent setup steps; `cloudflare-client.ts` is the `MailClient`. The user's R2 bucket holds one mailbox per address: keys are `<domain>/<mailbox>/<folder>/<stamp>.<index>`, where `<mailbox>` is `encodeMailbox` of the SMTP RCPT TO (received) or of the selected address (Sent copies). Stamps count down so lists are newest first, and the base64url index in the key holds from/to/subject plus envelope `rt` (RCPT TO) and `mf` (MAIL FROM) because the REST API cannot write custom metadata. `selectAccounts` in `auth.ts` maps `--account alice@<domain>` to one mailbox (one prefix) and `--account <domain>` or no selector to all; domain-wide lists find mailboxes with one delimited list, scan each and merge by stamp (one stamp page token resumes every mailbox). Reply/forward From is the message's mailbox, never headers. IDs are `<mailbox>:<folder>:<stamp>`; mailbox and stamp are permanent and lookups fall back to other folders of the same mailbox. Filters run client-side on 100-key list batches with stamp page tokens (`start_after`). The Worker `zele-domain-mail` is built from `domain-worker/` (`bun run build` there writes `zele/src/domain-worker.generated.ts`; a zele test fails while it is stale). It bundles `zele/src/mail-keys.ts`, the one place for key and app password formats, so Worker and CLI write identical keys. By default it only has the `email()` handler: it stores the mail, then forwards it to the addresses in `.zele-forward/<domain>` (written by `domain setup --forward`); only the store may throw, because a throw makes the sender retry. Bump `WORKER_VERSION` (and `ZELE_WORKER_VERSION` in `domain-worker/wrangler.jsonc`) when the bundle changes; setup redeploys older Workers and refuses to downgrade. Existing resources count as ours only with the `ZELE_WORKER_VERSION` binding or the `.zele` bucket object. One OAuth grant per domain row: Cloudflare rotates refresh tokens, so rows must never share one. Setup reruns keep the live routing mode (`pickRoutingMode`), so a flagless rerun never widens address-only routing to catch-all. Detached setup has no terminal: it records `running`/`failed` in `DomainSetup` (deleted on success) and `domain status` prints it as `last_setup`. `send_raw` runs with `maxRetries: 0` (see `docs/send-safety.md`).
- Mail apps (`zele domain imap enable <address>`, off by default): a stateless Rust gateway (`gateway/`, Fly.io, `mail.zele.sh`, IMAP 993 and SMTP 465, no IDLE) translates IMAP and SMTP into HTTPS calls to the user's own Worker at `zele-mail.<domain>` (a Worker custom domain, so the gateway needs no directory). `ensureWorker({ imap: true })` adds the IMAP bindings (`MAILBOX` Durable Object, `RPC_LIMITER`, `EMAIL`); without them `fetch()` answers 404, and a plain setup deploys exactly the receive-only bindings. In `domain-worker/`: `worker.ts` owns HTTP, auth and R2 bytes; `mailbox.ts` (one SQLite Durable Object per mailbox) owns UIDs, flags and modseq and writes explicit Seen changes to R2; `mailbox-index.ts` holds the pure sync rules. R2 stays the source of truth: the index finds mail written by `email()` or the CLI by listing keys (newest 50 on every poll, a full compare every hour) and can be rebuilt at any time. App passwords are `<8 id><24 secret>` base32; only `sha256(secret)` is stored, at `.zele-auth/<domain>/<mailbox>/<id>` in R2, written by the CLI, so the Worker has no admin API. The Worker decides everything from the credential; the gateway never selects a mailbox. `submit` sends one `EmailMessage` per recipient, strips headers Cloudflare refuses, claims each (Message-ID, recipient) pair first, files a notice mail in the inbox when only some recipients got the mail, and files no Sent copy (mail apps APPEND their own). Message bytes go out through `POST /bodies` (many messages per request, by uid), because Workers Free allows 100,000 requests per day. The gateway treats every Worker as hostile: anybody can log in with a domain they own and answer as its Worker. Contract: `docs/imap-gateway.md`.
- Custom-domain read state: Worker v8 records initial unread as `u: 1` in the key index. CLI and IMAP marks overwrite `<domain>/<mailbox>/.seen/<stamp>` with `read` or `unread`; R2 list sizes distinguish them. Worker v9 orders STORE, transfer completion and polls per mailbox. Polls export legacy unseen rows conditionally and rotate through 250 markers per folder using Durable Object KV cursors. Full comparisons and rebuilds read all markers. `ThreadRead` is separate, local reply safety.
- Mail sends do not retry transport or application errors. `SendUncertainError` means acceptance is unknown, not failed. After acceptance, cache invalidation, Sent-copy storage, mark-read, and draft cleanup must not fail the send. See `docs/send-safety.md`.
- Gmail quota: new Google projects get 6,000 units per minute per user (threads.get full costs 120, metadata 40). `GmailClient.fetchThread` reuses cached message payloads (they never change) and fetches only metadata plus new messages. Invalidation keeps rows and clears historyId. Label changes use `threads.modify` (10 units). See https://developers.google.com/workspace/gmail/api/reference/quota
- Calendar: commands use the `CalendarClient` interface in `calendar-client.ts`. `createCalendarClient` in `auth.ts` picks `GoogleCalendarApiClient` by granted scopes or `CalDavCalendarClient` by a discriminated `connection` (`google` bearer token or `basic` credentials). Password CalDAV discovers principal/home URLs instead of guessing them. Google calendar IDs stay emails; password CalDAV IDs are full discovered URLs. `primary` on password CalDAV resolves only when one calendar exists. Event IDs differ between REST and CalDAV (REST event id vs iCal UID).
- `zele/src/db.ts` owns the SQLite connection; `schema.ts` and `schema.sql` define storage.
- Root `README.md` and `skills/zele/SKILL.md` are the source docs. Copies in `zele/` are generated.
- New-mail events: `mail-events.ts` `readMailEvents()` is the only read path for agents. `mail watch` (`commands/watch.ts`) and the MCP event `mail.received` (`mcp-server.ts`) both call it, so they return the same mail and payload (`MailEventData`).
  ```
  mail watch ─┐                               ┌─► listArrivals per account (or domain mailbox) and folder
              ├─► readMailEventBatch(cursor) ─┤
  MCP check ──┘   read, wait MAIL_GROUP_MS,   └─► next cursor = base64url JSON { sourceKey: position }
                  read again if mail found
  ```
  zele stores nothing: the cursor holds one provider position per source, so `--after` replays mail that arrived while nothing ran, and a killed run resumes from the cursor hint it printed at start. A source missing from the cursor starts now. Network errors keep the position and warn; any other error is a `WatchSourceError` naming the account and folder. `getClients` fails when any `--account` selector matches nothing. Sender, subject and snippet are untrusted: docs and event descriptions must say so. `mail watch` only waits and prints candidates; backgrounding, reply validation and send approval are the agent's job (see the skill).
- Browser login (Google and Microsoft): every login uses PKCE S256 (`createPkce`) and a random `state`. Loopback clients (third-party Google clients, Microsoft) use `waitForOAuthCode` in `oauth-callback-server.ts`: it listens on `127.0.0.1` on a random port and checks the state in the callback and in a pasted redirect URL.
- zele Google client: zele.sh is the OAuth web client and holds the client secret (Worker secret `ZELE_WEB_CLIENT_SECRET`); the secret must never be in the CLI or npm package (search `zele/` for the `GOC` + `SPX-` secret prefix before committing). `website/src/oauth-handoff.ts`: `/oauth/google/start` shows a confirm code (base32 of sha256(state), same as `confirmCodeForState` in the CLI) and links to Google; the callback stores the code in an `OAuthHandoff` Durable Object (`idFromName(sha256(state))`, alarm-deleted after 10 minutes); `/api/v1/oauth/google/poll` returns it once; `/token` and `/refresh` add the secret and forward Google's body without storing or logging. CLI: `waitForZeleShOAuthCode`, `exchangeZeleShGoogleCode`, `refreshZeleShGoogleToken`; `createGoogleAuth` in `auth.ts` sets no `refresh_token` on the `OAuth2Client` and refreshes through `refreshHandler`, which throws `AuthError` on `invalid_grant` (`gmailBoundary` passes it through).
- Google clients: `OAUTH_CLIENTS` in `auth.ts`, a union on `redirect`: `loopback` (thunderbird/gnome/kde Desktop clients, embedded secrets and scopes) or `zele.sh` (client id only; scopes live in the Worker). `ZELE_GOOGLE_CLIENT` picks one (default thunderbird). `ZELE_CLIENT_ID` + `ZELE_CLIENT_SECRET` add the user's own client (`customGoogleClient`), with the fixed redirect `http://localhost:8089` so Web clients with one registered URI work; built-in loopback clients and Microsoft use `127.0.0.1` on a random port (both checked with curl to accept any port). A Google login deletes other Google `Account` rows of the same email, so one email is one account. Filter writes need `gmail.settings.basic`, which only the unverified `zele` client grants; `GmailClient` checks the stored token `scope` before the call. See `docs/google-oauth-verification.md`.
- `zele mcp` runs `serveStdio` from `@modelcontextprotocol/server` (SDK v2) with `createMcpServerFactory` in `mcp-server.ts`: `createCliTools` from `@goke/mcp` makes every command a tool, except the ones in `MCP_EXCLUDED_COMMANDS` in `cli.ts`, and the `EventsExtension` (SEP-3415) serves `mail.received` to protocol `2026-07-28` clients; older clients get tools only. goke runs each tool with a capturing ctx, so the tool result is what the command printed. Never write to stdout in that process: it is the JSON-RPC channel.

## command output

commands print only through the injected goke ctx: `const out: Output = createOutput(ctx)` at the top of each action, then `out.printYaml`, `out.hint`, `out.log`, `out.exit`, `out.fail`. pass `out` as the first argument to helpers that print.

never use `console.*`, `process.stdout` or `process.exit` in command files. in `zele mcp` stdout is the JSON-RPC channel and `process.exit` kills the server. `ctx.process.exit` throws instead, and goke turns it into an error tool result.

keep the `: Output` annotation: TypeScript only narrows after `out.fail(x)` (a `never` call) when `out` has an explicit type.

## development

to run the cli locally use `bun zele/src/cli.ts` (or `bun src/cli.ts` inside `zele/`). this repo is a bun workspace: `zele/` is the CLI package

## live testing on real accounts

the local zele DB is logged in to Tommy's real mail accounts. a mistake here changes real mailboxes or emails real people.

- **always ask the user before** running any command or script that touches a real account (labels, archive, trash, drafts, send, calendar events). read-only commands like `mail list`, `mail read`, `label list` are also included: ask first.
- prefer unit tests. only do live tests when they are needed, and say exactly what you will run and on which account.
- use a low-risk account the user owns, like `daer.tommy@gmail.com`. never pick an account without asking.
- **never send email to anyone except Tommy's own addresses** (the accounts listed by `zele whoami`). to test sending, send from one owned account to another owned account. never reply to or send into threads that include other people.
- clean up everything a live test creates (labels, drafts, events) and report what was changed.

## goke typing

do not add manual type annotations to `.action(async ...)` parameters in goke commands; rely on goke option inference.

## type guards

prefer shared generic guards over inline complex filter predicates. use `isTruthy` from `zele/src/api-utils.ts` in `Array.filter()` chains when removing nullable placeholders to keep code readable and type narrowing predictable.

## tui

the TUI is launched via `zele` (the root command, no subcommand). the mail-tui.tsx file uses termcast, a raycast extension API re-implementation for the terminal. it implements basically all raycast APIs but renders as a TUI. termcast command is run globally. running termcast dev will show the tui and refresh it on file changes. global termcast is linked to the kimaki termcast project. you can apply fixes there finding it with kimaki project list if needed.

@termcast/utils is also a reimplementation of @raycast/utils for termcast.

to try out and test the tui you must use tuistory. it is a cli to launch, control and see long running tui processes like ours. it also has a js api like playwright to test tui applications.

you must do tuistory --help to see how to use it. this is the only way to try out the mail-tui file. after changes made to that file always try out changes using tuistory cli. or adding test that use the tuistory js api. to read tuistory js api opensrc it and read the readme file.

## database

zele uses a single SQLite database at `~/.zele/sqlite.db` as the source of truth for CLI state.

Use Drizzle + `node:sqlite` (`DatabaseSync`). Do not use Prisma or `@libsql/client` for this file DB. Their local adapters can leave writes in a zombie transaction that rolls back on process exit.

Do not add `.limit(1)` on drizzle `update`/`delete`. `node:sqlite` is not built with `SQLITE_ENABLE_UPDATE_DELETE_LIMIT`. Node throws `near "limit": syntax error`. Bun hides it.

Schema lives in `zele/src/schema.ts`. Table and column names must match the existing file (PascalCase tables, camelCase columns). Runtime DDL is `zele/src/schema.sql`, applied on startup.

Tables:
- `Account`: OAuth / IMAP tokens per email + appId
- `Thread`: cached mail read payloads
- `Label` / `Profile` / `CalendarList`: cached API payloads
- `ThreadRead`: last message shown by `mail read` (not a cache)
- `SyncState`: per-account sync cursors such as Gmail history ids
- `DomainSetup`: last unfinished or failed `zele domain setup` per domain

## changesets

After completing a fix or feature, add a `.changeset/*.md` file at the repo root instead of editing CHANGELOG.md. Never edit CHANGELOG.md directly; it is generated at publish time. Never bump `package.json` version manually. Load the `changesets` skill for format and rules.

## migrations

`zele/src/db.ts` runs `zele/src/schema.sql` on startup (idempotent migration) so new tables/indexes are applied automatically on each CLI process start.

## error handling

this project follows the [errore](https://errore.org/) pattern: errors as values, not exceptions.

read the errore best practices and skill before writing any error handling code:
- https://errore.org/
- https://github.com/remorses/errore

### rules

- **never use try/catch**. use `errore.tryAsync()` or `errore.tryFn()` to wrap external library calls that throw. these return `Error | T` unions instead of throwing.
- **use `errore.tryAsync({ try, catch })`** at the boundary layer (googleapis, tsdav) to convert throws into typed error values. see the `gmailBoundary()` and `caldavBoundary()` helpers in the client files.
- **use `errore.tryFn()`** for synchronous boundary calls (e.g. JSON.parse, iCal parsing).
- **return errors as values** from client methods. use `return new AuthError(...)` not `throw new AuthError(...)`.
- **check with instanceof** at the call site: `if (result instanceof Error) out.fail(result)`.
- **use `instanceof Error`** (base class) when you want to catch any domain error. use `instanceof AuthError` etc. when you need specific handling.
- **use `errore.unwrap()`** at entry points where failure is fatal (login, migration).
- **define tagged error classes** in `zele/src/api-utils.ts` using `errore.createTaggedError()` with `$variable` interpolation.
- **use `out.fail(err)`** in command files instead of manual `out.error()` + `out.exit(1)`. `out` comes from `createOutput(ctx)` (see "command output" above).
- **never string-match error messages**. use instanceof narrowing instead. the only exception is `isAuthLikeError()` which translates external library exceptions at the boundary.

### errore.try is only for external code

`errore.tryAsync` and `errore.tryFn` must only wrap **external library calls** that throw (googleapis, tsdav, ts-ics). never wrap our own functions or methods with `errore.try`. instead, push the boundary as deep as possible — the method that calls the external library should use `gmailBoundary()`/`caldavBoundary()` internally and return errors as values. callers then check with `instanceof Error`, no wrapping needed.

```typescript
// bad: wrapping our own method with errore.tryAsync
const result = await errore.tryAsync(() => this.listHistory(...))
if (result instanceof Error) ...

// good: listHistory uses gmailBoundary internally, returns errors as values
const result = await this.listHistory(...)
if (result instanceof Error) ...
```

if you find yourself wrapping an internal method with `errore.try`, that method should be converted to return errors as values instead. the boundary belongs inside the method, not at the call site.

### boundary pattern

wrap external library calls with `errore.tryAsync` via the boundary helpers:

```typescript
// gmail-client.ts uses gmailBoundary(), calendar-client.ts uses caldavBoundary()
// both convert auth errors to AuthError and others to ApiError

const res = await gmailBoundary(this.account?.email ?? 'unknown', () =>
  withRetry(() => this.gmail.users.threads.list({ userId: 'me', ... })),
)
if (res instanceof AuthError) return res
if (res instanceof Error) return res
```

for "skip on failure" patterns inside mapConcurrent:

```typescript
const detail = await gmailBoundary(email, () => withRetry(() => api.get(...)))
if (detail instanceof AuthError) return detail // mapConcurrent short-circuits
if (detail instanceof Error) return null       // skip this item
```

### error-aware concurrency

`mapConcurrent` is error-aware: if any callback returns an `Error`, it stops spawning new work and returns that error as a value. callbacks should return typed errors for fatal failures and `null` for skip:

```typescript
const results = await mapConcurrent(items, async (item) => {
  const res = await boundary(email, () => fetchItem(item))
  if (res instanceof AuthError) return res  // aborts batch, returned to caller
  if (res instanceof Error) return null     // skip this item
  return res
})
if (results instanceof Error) return results
// results is typed without Error — only success values and nulls
```

the return type uses `ExcludeError<R>[] | ExtractError<R>` so the success branch has no error types in it.

### preserve error cause

when wrapping external errors in typed error values, always pass `cause` so the original error (stack trace, status code, response body) survives for debugging:

```typescript
new ApiError({ reason: String(err), cause: err })
```

never flatten errors to strings only — `String(err)` loses structured data that's critical for debugging production issues.

### throws are acceptable in two places

1. **async generators** — generators can't return error values to `for await` consumers. throws are the only propagation mechanism.
2. **`withRetry`** — the retry loop is the one place where try/catch is the fundamental mechanism (it catches rate limit errors from external SDKs to retry them).

everywhere else, return errors as values.

### code style: go-like flat structure

write error handling in a flat, go-like, non-nested style. check errors early and return/exit immediately. avoid deep nesting.

```typescript
// good: flat, early return
const result = await client.getEvent({ calendarId, eventId })
if (result instanceof Error) out.fail(result)
// continue with result...

// bad: nested
try {
  const result = await client.getEvent({ calendarId, eventId })
  if (result) {
    // deeply nested logic...
  }
} catch (err) {
  // error handling far from the call site
}
```

<!-- opensrc:start -->

## Source Code Reference

Source code for dependencies is available in `opensrc/` for deeper understanding of implementation details.

See `opensrc/sources.json` for the list of available packages and their versions.

Use this source code when you need to understand how a package works internally, not just its types/interface.

### Fetching Additional Source Code

To fetch source code for a package or repository you need to understand, run:

```bash
npx opensrc <package>           # npm package (e.g., npx opensrc zod)
npx opensrc pypi:<package>      # Python package (e.g., npx opensrc pypi:requests)
npx opensrc crates:<package>    # Rust crate (e.g., npx opensrc crates:serde)
npx opensrc <owner>/<repo>      # GitHub repo (e.g., npx opensrc vercel/ai)
```

<!-- opensrc:end -->

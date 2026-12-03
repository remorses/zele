# IMAP and SMTP gateway for custom domains (human)

- User, 2026-12-03: "can we use fly.io instead to deploy the IMAP and SMTP gateway", "can we put password step in imap enable instead",
  "if possible can we keep one single worker", "for the ddos issue lets use a cloudflare rate limit binding".
- A stateless Rust gateway on Fly.io (`gateway/`) translates IMAP and SMTP into HTTPS calls to the user's own
  `zele-domain-mail` Worker. Mail and state stay in the user's Cloudflare account.
- User, 2026-12-03: "Let's deploy to IAD instead of Europe, so it's closer to American users". The gateway runs in Fly region `iad`, one machine, shared IPv4 (Fly terminates TLS, so no dedicated IP).
- Off by default. `zele domain imap enable <address>` turns it on and prints the first app password.
- One Worker: the same script gets `fetch()`, the `Mailbox` Durable Object and a rate limit binding.
- (agent) No IDLE and no WebSocket in the first version: clients poll. Why: no extra moving parts and no
  Durable Object duration cost. Lost: instant new-mail push.
- (agent) UIDs and flags live in a SQLite Durable Object per mailbox. Why: IMAP UIDs must grow per folder and
  be assigned atomically; R2 keys cannot do that. Lost: a design with R2 only.
- (agent) App password hashes are R2 objects under `.zele-auth/`, written by the CLI. Why: the Worker needs
  no admin API.
- (agent) An uncertain send answers SMTP 554, never 4xx, and its Message-ID stays claimed for 7 days. Why: mail clients retry 4xx and could send twice. Lost: retrying the same message after an unknown result; the user writes a new one.
- User, 2026-12-03 (paraphrased): the open-source project that parts of the gateway are adapted from is not named in documentation, commits or code. gateway/NOTICE keeps its MIT copyright and permission notice and the list of adapted files, as the license requires.
- (agent) The gateway treats every Worker as hostile: byte caps on every answer, memory and temp-file budgets per session and per client, a timeout on every wait. Why: anybody can log in with a domain they own and answer as its Worker; a review proved that one such login could fill the memory of the shared gateway.
- (agent) Message bytes go through `POST /bodies` (up to 100 messages per request, by uid) and entries carry no R2 key. Why: one request per message used up the Workers Free quota (100,000 per day) on a first sync. Lost: the Worker reads a body without asking the Durable Object.
- (agent) A send claim is per (Message-ID, recipient), and a partial delivery files a notice mail in the inbox. Why: mail apps split long recipient lists over several transactions, and they do not show the text of a 250 reply.
- (agent) The Worker rate limit counts only requests whose password is not cached. Why: every mail app shares the gateway IP, so a limit on all requests let one mailbox lock out the others.
- Open: Fly keepalive probes every 5 s on idle connections; WAF rule for the gateway IP if the public Worker URL is flooded.
- Lives in: `gateway/`, `domain-worker/`, `zele/src/commands/domain.ts`, `zele/src/cloudflare-api.ts`, `docs/imap-gateway.md`.

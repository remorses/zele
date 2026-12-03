# zele-domain-worker

Source of the **zele-domain-mail** Worker. The zele CLI uploads its bundle to the user's own Cloudflare account
(`ensureWorker` in `zele/src/cloudflare-api.ts`). It is never deployed with wrangler.

```
email()  ──► R2: <domain>/<mailbox>/inbox/<stamp>.<index>          always on
fetch()  ──► API for the zele mail gateway (IMAP and SMTP)          only after `zele domain imap enable`
             ├─ R2: message bytes, app password hashes
             └─ Mailbox Durable Object: UIDs, flags, modseq
```

The HTTP contract is in [docs/imap-gateway.md](../docs/imap-gateway.md).

## Run it locally

```sh
bun run seed        # one mailbox (hello@example.test), one app password, three inbox messages. Prints the password
bun run dev         # http://127.0.0.1:8799, local R2 and Durable Object in .wrangler/state
```

Then call it with the seeded address and password:

```sh
curl -s -u 'hello@example.test:<password>' -X POST http://127.0.0.1:8799/rpc -d '{"op":"folders"}'
curl -s -u 'hello@example.test:<password>' -X POST http://127.0.0.1:8799/rpc -d '{"op":"snapshot","folder":"inbox","since":0}'
```

- **Seed more mail** while the server runs: `bun run seed` again writes three more messages and a second password.
  The first poll after that returns them as new, unread mail.
- **Another address:** `bun scripts/seed-local.ts someone@example.test`.
- **Submitted mail is not sent** locally: wrangler writes each message to a temp `.eml` file and logs its path.
- **Reset:** stop the server and delete `.wrangler/state`.

## Files

| File | What it owns |
| --- | --- |
| `src/worker.ts` | HTTP routes, auth, R2 message bytes, Email Sending |
| `src/mailbox.ts` | `Mailbox` Durable Object: the IMAP index (UIDs, flags, modseq) |
| `src/mailbox-index.ts` | Pure rules: R2 listing to UIDs, flag changes |
| `src/mail.ts` | `email()` handler and header cleanup for submitted mail |
| `../zele/src/mail-keys.ts` | R2 key format and app password format, shared with the CLI |

## After a change

```sh
bun run typecheck && bun run test     # tests run in workerd
bun run build                         # writes zele/src/domain-worker.generated.ts
```

Then bump `WORKER_VERSION` in `zele/src/cloudflare-api.ts` and `ZELE_WORKER_VERSION` in `wrangler.jsonc`.
A test in `zele` fails while the generated bundle is stale.

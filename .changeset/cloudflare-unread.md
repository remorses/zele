---
'zele': minor
---

New custom-domain mail starts unread. Use `zele mail list --filter 'is:unread'` or `zele mail search 'is:read from:ann'`. Only `mail read-mark` and `mail unread-mark` change the flag in the CLI. Read state follows mail across machines, folders and optional IMAP apps.

Run `zele domain setup example.com` to update the Worker to v8. Keep `--receive-only` for receive-only domains. Older messages default to read. Refresh existing IMAP mailboxes to import unread flags.

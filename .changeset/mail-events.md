---
'zele': minor
---

Agents can follow new mail without losing any. `zele mail watch` now prints the whole batch of new emails (mail a few seconds apart comes out together), then a `cursor` and the exact `next` command. Run `next` to keep watching: `--after` replays every email that arrived since, also while no command ran or after a shell timeout killed a run. The cursor is also printed as a hint as soon as watching starts.

```bash
zele mail watch --account me@example.com --account example.org
zele mail watch --account me@example.com --account example.org --after eyJrM2h...
```

The cursor comes from the provider (Gmail history, IMAP UIDs, custom-domain R2 keys, zele.sh), so zele stores nothing. When Gmail history expired or an IMAP folder was renumbered, the output lists it under `gaps`. Each item has `account`, `folder`, `thread_id`, `from`, `to`, `subject`, `date`, `snippet` and the `read` command to run next.

`zele mcp` also serves the MCP event `mail.received` (MCP events, protocol 2026-07-28), so clients such as OpenCode automations wake an agent on new mail. A subscription picks one account, several or all, plus `folder` and `filter`, and resumes from its cursor. It uses the same read path and payload as `mail watch`. Older MCP clients still get the tools.

Breaking: `--account` with an address that matches no account is now an error that names it, in every command, also when the other addresses are valid.

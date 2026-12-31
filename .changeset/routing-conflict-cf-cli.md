---
'zele': patch
---

When `zele domain setup` stops because the catch-all or an address rule already sends mail elsewhere, the error now prints the exact Cloudflare CLI (`cf`) command that points that rule at zele, the setup command to run next (with `--forward` for addresses the old rule forwarded to), and the command that puts the rule back.

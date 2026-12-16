---
'zele': patch
---

Mail commands on a custom domain now warn when its Worker is older than the installed zele, with the command to update it:

```
# The zele-domain-mail Worker for example.com is v6, this zele has v7. Update it: zele domain setup example.com
```

The check makes no Cloudflare request: `zele domain setup`, `zele domain imap enable` and `zele domain status` save the deployed version on this machine. Before, `mail list` guessed the version from the newest inbox message, so it could keep warning after an update.

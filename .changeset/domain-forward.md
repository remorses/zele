---
'zele': minor
---

Custom domains can forward received mail to other inboxes. The Worker stores every mail in R2 first, then forwards a copy, so you keep reading in Gmail or share an address with a teammate while zele still sees every message:

```bash
zele domain setup example.com --forward me@gmail.com --forward team@outlook.com
zele domain setup example.com --no-forward
```

Each address must be a verified destination address in Cloudflare Email Routing. Reruns without `--forward` keep the list, and `zele domain status` shows it. This deploys Worker v11: run `zele domain setup <domain>` once after updating.

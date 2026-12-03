---
'zele': minor
---

Add IMAP and SMTP for custom domains, so Apple Mail, Thunderbird or a phone can read and send the mail that `zele domain setup` hosts in your Cloudflare account.

```bash
zele domain imap enable hello@example.com
```

The command prints the settings for the mail app and an app password, shown once:

```
┌──────────────────────────────────────────────────────┐
│  Mail app settings                                   │
│                                                      │
│  Email      hello@example.com                        │
│  Username   hello@example.com                        │
│  Password   amca-4ia6-7mzu-sfct-d2x4-h6tn-fxxh-irkw  │
│                                                      │
│  Incoming   IMAP  mail.zele.sh  port 993  SSL/TLS    │
│  Outgoing   SMTP  mail.zele.sh  port 465  SSL/TLS    │
└──────────────────────────────────────────────────────┘
```

It is **off by default**. Mail apps connect to the zele mail gateway, which keeps nothing and forwards every operation over HTTPS to an API on your own `zele-domain-mail` Worker at `zele-mail.<domain>`. Mail, read state and password hashes stay in your Cloudflare account. Your mail and the app password pass through the gateway (hosted on Fly.io, which terminates TLS) while a mail app reads or sends.

```bash
zele domain password create hello@example.com --name laptop   # one password per device
zele domain password list
zele domain password delete k7qw93fd
zele domain imap disable example.com --force
```

- An app password opens one mailbox and can only send as its address.
- Mail apps poll for new mail (no IDLE push yet). Folders are Inbox, Sent, Drafts, Archive and Trash.
- When a sent message reaches only some recipients, a notice mail in the inbox names the others.
- `zele domain status` shows an `imap` line. `zele domain remove` also turns IMAP off for the domain.
- The Worker moves to v7. Run `zele domain setup <domain>` again to update it; domains that do not turn IMAP on keep exactly the receive-only bindings.
- `mail list --folder drafts` now lists drafts that mail apps saved.

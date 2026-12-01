---
'zele': minor
---

Add `zele domain setup <domain>` to send and receive mail on your own domain with your own Cloudflare account. It signs in with Cloudflare OAuth in the browser, then sets up Email Sending, Email Routing, an R2 bucket and a small Worker in your account. zele.sh is never in the mail path.

```sh
zele domain setup example.com
zele mail list --account hello@example.com
zele mail send --account hello@example.com --to bob@example.org --subject Hi --body Hello
```

- Catch-all is the default at the zone apex. Subdomains use an address rule. Use `--no-catch-all` for address-only routing at the apex, and `--catch-all` to switch back; other literal rules stay unchanged.
- Send from any address on the domain with `--from`. Replies go out from the address the mail was delivered to, taken from the SMTP envelope, never from the sender-controlled To header. Colleagues on the same domain are normal reply recipients.
- Run setup again to update the Worker after a zele upgrade, or to add the same domain on another machine with a separate OAuth grant. Reruns keep the live routing mode, so a plain rerun never widens address-only routing to catch-all. Keep `--receive-only` on reruns of receive-only domains. Setup refuses a foreign Worker or nonempty unmarked bucket and never downgrades a newer Worker.
- `zele domain status` shows the Worker version, sending and receiving, and the error of a failed or unfinished background setup (`last_setup`). It exits 1 when setup failed or receiving does not work. `zele domain list` and `zele domain remove` manage domains; `domain remove` is not exposed as an MCP tool.
- Setup never replaces another mail provider's MX records. Before login and before any Cloudflare change, it looks up the domain's MX records in public DNS. If they point to another provider (for example Google Workspace), it stops and suggests a subdomain, such as `zele domain setup mail.example.com`. Reruns check again. Email Routing MX records do not stop setup.
- Errors explain the fix, for example a domain that is not in Cloudflare, R2 that is not enabled, or a plan that only sends to verified addresses.

Custom-domain accounts support list, read, search, send, reply, forward, archive, trash, attachments and watch. Unread, stars, spam, drafts and labels are not available.

- One mailbox per address. Mail is filed under the address it was delivered to (SMTP envelope), so catch-all aliases get their own mailbox. `--account alice@example.com` lists only alice's mailbox and sends and files Sent copies as alice; `--account example.com` or no `--account` lists every mailbox merged newest first. `zele domain status` shows the mailboxes. Replies and forwards go out as the message's mailbox.
- Search and watch filters support `from:`, `to:`, `subject:`, `deliveredto:` and plain words. Lists show `delivered_to`, the address that received each message.
- Filtered lists read 100 messages per R2 call and page with a token that never skips matches. Watch usually needs one call per poll, whatever the filter.
- Message IDs keep working after archive or trash.

Document one-command self-hosting, the direct CLI-to-Cloudflare mail path, OAuth permissions, and storage and search limits. No zele-operated mail proxy or storage receives custom-domain mailbox contents. Messages still travel to external senders and recipients and to the user's computer for reading.

Explain privacy, resource ownership, portable raw MIME mail, and OAuth permissions before showing the authorization link. Link to the open-source repository so users can inspect what they authorize.

Group domain commands in help. OAuth setup uses goke's background daemon in agent and non-interactive shells. It returns the browser link without blocking and directs users to `domain status` for completion. Interactive terminals stay attached. Reject a bare or invalid `--address` before starting login, and keep interactive domain setup out of MCP tools.

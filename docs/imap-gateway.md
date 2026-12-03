---
title: IMAP and SMTP gateway
description: Architecture and HTTP contract between the zele mail gateway and the zele-domain-mail Worker.
---

# IMAP and SMTP gateway

Mail apps (Apple Mail, Thunderbird, phones) read and send custom-domain mail through a **stateless gateway**.
The gateway only translates IMAP and SMTP into HTTPS calls. All mail and all state stay in the user's own
Cloudflare account. It is **off by default**: `zele domain imap enable hello@example.com` turns it on.

```
 mail app ──IMAP 993 / SMTP 465 (TLS)──► gateway (mail.zele.sh, Fly.io, Rust, no disk state)
                                             │  HTTPS, Authorization: Basic address:app-password
                                             ▼
                              https://zele-mail.<domain>   (custom domain of the user's Worker)
                              zele-domain-mail Worker ──► Mailbox Durable Object (SQLite: UIDs, flags)
                                             │       ──► R2 bucket (raw .eml, same keys as the CLI)
                                             └──────►   Email Sending (submitted mail)
```

- **No IDLE, no WebSocket.** The gateway does not advertise `IDLE`; mail apps poll.
- **The Worker is the only authority.** The gateway forwards the credential on every call and never selects a mailbox.
- **The CLI does not use this API.** It keeps using R2 through the Cloudflare REST API. The Durable Object
  finds CLI changes by comparing its index with the R2 key list.

## Authentication

Every request carries HTTP Basic auth: the mailbox address and an **app password**.

```http
Authorization: Basic base64("hello@example.com:abcd-efgh-ijkl-mnop-qrst-uvwx-yzab-cdef")
```

- An app password is 32 lowercase base32 chars (`a-z2-7`), shown in groups of 4. Dashes, spaces and case are ignored.
- The first 8 chars are the **id**, the other 24 the **secret** (120 bits).
- The CLI stores `{ "v": 1, "hash": sha256hex(secret), "name": "...", "createdAt": "ISO" }` in R2 at
  `.zele-auth/<domain>/<mailbox>/<id>`. `<mailbox>` is `encodeMailbox(address)`. Revoke = delete the object.
- The Worker rejects a wrong format before any R2 read, compares hashes in constant time, and may cache a
  successful check for 60 seconds.
- One password opens exactly one mailbox: the one of its address.

## Folders

Fixed set. The API uses the storage names; the gateway maps them to IMAP names and SPECIAL-USE flags.

| API name | IMAP name | SPECIAL-USE |
| --- | --- | --- |
| `inbox` | `INBOX` | |
| `sent` | `Sent` | `\\Sent` |
| `drafts` | `Drafts` | `\\Drafts` |
| `archive` | `Archive` | `\\Archive` |
| `trash` | `Trash` | `\\Trash` |

IMAP CREATE, RENAME and DELETE answer `NO`.

## Types

```ts
type FolderName = 'inbox' | 'sent' | 'drafts' | 'archive' | 'trash'

type Folder = {
  name: FolderName
  uidValidity: number   // changes only when the index is rebuilt
  uidNext: number
  highestModseq: number // grows by one on every change in the folder
  total: number
  unseen: number
}

type Entry = {
  uid: number
  key: string     // R2 key; pass it back to GET /body
  size: number    // bytes of the raw message
  date: string    // ISO internal date
  flags: string[] // IMAP system flags (\\Seen, \\Flagged, \\Answered, \\Deleted, \\Draft) and keywords
  modseq: number
}

type ApiError = { error: { code: string; message: string } }
```

## POST /rpc

JSON body, JSON response. `content-type: application/json`.

```ts
type Rpc =
  | { op: 'folders' }
  // → { address: string; folders: Folder[] }
  | { op: 'snapshot'; folder: FolderName; since: number; after?: number }
  // → { folder: Folder; changed: Entry[]; gone: number[]; more: boolean }
  //   changed: entries with modseq > since and uid > after, ascending by uid, at most 5000 per call.
  //   more: call again with after = last uid. gone: uids removed after modseq `since` (empty when since is 0,
  //   and only on the first page). When paging, keep the highestModseq of the FIRST page as the next since.
  | { op: 'flags'; folder: FolderName; uids: number[]; mode: 'add' | 'remove' | 'replace'; flags: string[] }
  // → { folder: Folder }   at most 5000 uids per call. Flags that cannot be stored (\\Recent, bad atoms) are ignored.
  | { op: 'move'; folder: FolderName; to: FolderName; uids: number[]; copy?: boolean }
  // → { uidValidity: number; pairs: [from: number, to: number][] }   uidValidity is the destination's.
  //   At most 100 uids per call. A move to the same folder is 400; a copy to the same folder is allowed.
  //   uids that no longer exist are left out of pairs. \\Deleted is not carried over.
  | { op: 'expunge'; folder: FolderName; uids?: number[] }
  // → { gone: number[] }   deletes messages flagged \\Deleted (only the listed uids when given), at most 1000 per
  //   call. Without uids, call again while a call returns 1000.
```

`folders` is also the login check: `401` means a wrong address or password.

## Message bytes

```http
GET  /body?key=<url-encoded Entry.key>           → 200 message/rfc822, streamed, with content-length
PUT  /append/<folder>?flags=<comma list>&date=<ISO>   body: raw message → { uid: number; uidValidity: number }
POST /submit?from=<address>&to=<address>&to=...       body: raw MIME    → { accepted: string[]; rejected: string[] }
```

- `body`: the Worker checks that the key is inside the authenticated mailbox. It does not call the Durable Object.
- `append`: stores the message in R2 and assigns its UID. `flags` can be empty; `date` is optional (default: now).
- `submit`: `from` must be the authenticated address, and the message must have exactly one From mailbox, equal to it (any display name). The Worker sends through Cloudflare
  Email Sending, one send per recipient, and refuses a second submit with the same `Message-ID` (`409 duplicate`).
  `rejected` lists recipients Cloudflare did not take while others were accepted; the response then has a `message`.
  The Worker removes `Bcc` and headers Cloudflare refuses (anything not standard and not `X-`), and adds a
  `Message-ID` when there is none.
- **No Sent copy is filed by `submit`.** Mail apps save their own copy with IMAP APPEND to `Sent`; a second
  copy would be a duplicate.
- `append` to `sent` is a normal append. New mail found in `inbox` after the first index build is unread;
  everything else found in R2 counts as read.
- Maximum message size: 25 MiB (`413 too_large`).

## Errors

| Status | code | Gateway behavior |
| --- | --- | --- |
| 400 | `bad_request` | IMAP `BAD` / SMTP `501` |
| 401 | `unauthorized` | IMAP `NO [AUTHENTICATIONFAILED]`, SMTP `535`; close an open session |
| 403 | `forbidden` | sender not allowed: SMTP `550 5.7.1` |
| 404 | `not_found` | IMAP `NO [NONEXISTENT]` |
| 409 | `duplicate` | SMTP `250` (already sent, do not send again) |
| 413 | `too_large` | SMTP `552`, IMAP `NO [TOOBIG]` |
| 422 | `send_rejected` | Cloudflare refused the mail: SMTP `550` with the message |
| 429 | `rate_limited` | wait `retry-after` seconds, retry idempotent calls, else IMAP `NO [UNAVAILABLE]` / SMTP `451` |
| 502 | `send_uncertain` | acceptance unknown, now or in an earlier submit of the same `Message-ID`: SMTP `554` "delivery status unknown, not sent again" (never a 4xx: clients would retry and may send twice, see `docs/send-safety.md`). The Worker keeps the Message-ID claimed for 7 days, so the same message is never sent again; the user writes a new one |
| 5xx | other | IMAP `NO [UNAVAILABLE]`. For `submit`: SMTP `554`, like `send_uncertain` (the gateway cannot know if the mail went out). Before `submit` was called: SMTP `451` |

Every response has `x-zele-worker: <WORKER_VERSION>`.

## Gateway rules

- **Worker URL:** `https://zele-mail.<domain of the login address>`. Nothing else is configurable per user.
- **SSRF:** the domain comes from an untrusted login name. The gateway resolves the host itself and refuses
  private, loopback, link-local and unique-local addresses (this includes Fly's private network), and never follows redirects.
- **Stateless:** no disk state. Session state (selected folder, message list, credential) lives in memory per connection.
- **Limits:** connections per client IP, a delay after failed logins, and timeouts for idle and unauthenticated connections.
- **Logs:** never log passwords, message content, subjects or addresses of other people.

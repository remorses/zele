# zele mail gateway

**IMAP and SMTP for mail apps, with no mail on the server.** A stateless Rust process that turns every IMAP and
SMTP command into an HTTPS call to the user's own `zele-domain-mail` Worker.

```
 Apple Mail, Thunderbird, iOS ──IMAP 993 / SMTP 465──► Fly proxy (TLS, PROXY v2) ──► gateway :1993 / :1465
                                                                                        │
                       Authorization: Basic address:app-password, on every call ◄───────┘
                                                                                        ▼
                                          https://zele-mail.<domain>  (the user's Worker: R2 + Durable Object)
```

The HTTP contract is in [docs/imap-gateway.md](../docs/imap-gateway.md). The gateway keeps nothing on disk; a session's
folder view lives in memory until the connection closes.

## Run it locally

Start the Worker first (see [domain-worker/README.md](../domain-worker/README.md)), then:

```sh
openssl req -x509 -newkey rsa:2048 -nodes -keyout /tmp/key.pem -out /tmp/cert.pem -days 1 -subj /CN=localhost
ZELE_GATEWAY_CERT=/tmp/cert.pem ZELE_GATEWAY_KEY=/tmp/key.pem \
ZELE_GATEWAY_IMAP_ADDR=127.0.0.1:1993 ZELE_GATEWAY_SMTP_ADDR=127.0.0.1:1465 \
ZELE_WORKER_URL=http://127.0.0.1:8799 ZELE_LOG_FORMAT=text cargo run
```

```sh
curl -k --user 'hello@example.test:<app password>' 'imaps://127.0.0.1:1993/INBOX;UID=1'
```

## Tests

```sh
cargo test                                   # pure parts: parsers, address filter, mappings
cargo clippy --all-targets -- -D warnings
uv run tests/integration.py                  # real clients against the real local Worker
```

The integration script builds the gateway, starts it with a throwaway certificate, seeds a mailbox and drives it
with Python `imaplib` and `smtplib`, `curl` and raw sockets. It logs each step and prints a pass/fail table.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `ZELE_GATEWAY_IMAP_ADDR` | `0.0.0.0:1993` | IMAP listener |
| `ZELE_GATEWAY_SMTP_ADDR` | `0.0.0.0:1465` | SMTP submission listener |
| `ZELE_GATEWAY_HEALTH_ADDR` | `0.0.0.0:8080` | `GET /health`: 200, or 503 while shutting down |
| `ZELE_GATEWAY_CERT`, `ZELE_GATEWAY_KEY` | unset | PEM files. Set both for **own TLS**. Unset: **proxy mode**, every connection must start with a PROXY v2 header |
| `ZELE_GATEWAY_HOSTNAME` | `mail.zele.sh` | Name in the IMAP greeting and the SMTP banner |
| `ZELE_WORKER_URL` | unset | Tests only: one Worker URL for every login. Refused unless IMAP and SMTP bind to loopback |
| `ZELE_LOG_FORMAT` | `json` | `text` for local runs |
| `RUST_LOG` | `info` | Log filter |

## What it speaks

**IMAP4rev1**, implicit TLS only:

```
IMAP4rev1 AUTH=PLAIN SASL-IR LITERAL+ UIDPLUS MOVE SPECIAL-USE NAMESPACE ID
```

No IDLE: mail apps poll. A selected folder is refreshed with `snapshot` on NOOP, CHECK and after the session's own
changes, so new mail, flag changes and expunges from other apps show up on the next poll. EXPUNGE is never sent
during FETCH, STORE or SEARCH by sequence number (RFC 3501 7.4.1).

**SMTP submission**, implicit TLS only:

```
250-AUTH PLAIN LOGIN
250-PIPELINING
250-SIZE 26214400
250-8BITMIME
250 ENHANCEDSTATUSCODES
```

MAIL FROM and the From header must be the login address. At most 50 recipients.

## How commands map to the Worker

| Client does | Worker call |
| --- | --- |
| LOGIN, AUTHENTICATE PLAIN, SMTP AUTH | `folders` (401 means a wrong password) |
| LIST, LSUB, NAMESPACE | none: the five folders are fixed |
| STATUS | `folders` |
| SELECT, EXAMINE, NOOP, CHECK | `snapshot`, following `more` |
| FETCH of headers or bodies | `GET /body`, a few at a time, header-only reads stop at the blank line |
| FETCH BODY[] without PEEK | `flags` add `\Seen`, then `snapshot` |
| STORE | `flags` in batches of 5000, then `snapshot` |
| COPY, MOVE | `move` in batches of 100, then `snapshot` |
| EXPUNGE, UID EXPUNGE, CLOSE | `expunge` in batches of 1000 |
| SEARCH | done in the gateway; reads headers or bodies with `GET /body` only when a key needs them. Header keys match RFC 2047 decoded values, BODY and TEXT also decoded text parts, without case in any script |
| APPEND | `PUT /append/<folder>`, streamed from a temp file |
| SMTP DATA | `POST /submit`, streamed from a temp file, sent **once** |
| CREATE, DELETE, RENAME | none: `NO [CANNOT]` |

## Limits

| Limit | Value |
| --- | --- |
| Connections, all clients | 2000 |
| Connections per IPv4 address or IPv6 /64 | 30 |
| Time to log in | 60 s |
| Idle timeout | IMAP 30 min, SMTP 5 min |
| Failed login delay per client | 1 s, doubling to 30 s, forgotten after 15 min. Only failures wait; a success neither waits nor resets the count |
| Message size (APPEND literal, SMTP DATA) | 25 MiB |
| IMAP command line with literals | 64 KiB (8 KiB before login) |
| Message bodies in memory, all sessions | 192 MiB |

## Security

- **SSRF.** The Worker host comes from the login name. Only plain lowercase domains pass, the gateway resolves the
  host itself, refuses it if any address is loopback, private, CGNAT, link-local, unique-local (Fly's `fdaa::/16`),
  multicast or reserved, and pins the connection to the vetted addresses. HTTPS only, no redirects, no proxies.
- **Logs** hold the session number, client IP and the login's domain. Never passwords, message bytes, subjects or
  recipients. A failed login logs a `reason`: `bad_address`, `bad_password_format`, `bad_sasl`, `dns_failed`,
  `address_refused` or `unauthorized`; a Worker that can't be asked logs `worker_unavailable`.
- **Sends** are never retried. An outcome the gateway can't know is `554`, never `4xx` (see
  [docs/send-safety.md](../docs/send-safety.md)).

## Deploy

`fly.toml` runs one always-on machine in `ams`. Fly terminates TLS on 993 and 465 and forwards plain TCP with a
PROXY v2 header to 1993 and 1465. Only the Fly proxy and the organization's private network can reach those ports.

```sh
fly certs add mail.zele.sh -a zele-mail-gateway
fly deploy --config gateway/fly.toml gateway/
```

Code in `src/fetch.rs`, `src/search.rs` and parts of `src/smtp.rs` and `src/imap.rs` is adapted from
third-party MIT code. See [NOTICE](NOTICE) for its copyright and license.

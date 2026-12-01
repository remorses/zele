---
title: Mail send safety
description: Delivery outcomes, duplicate-send risks, upstream evidence, and local regression coverage.
---

# Mail send safety

**Acceptance is not delivery.** Gmail success and SMTP's final `250` confirm submission to a server. They do not confirm delivery to every recipient.

| Result | Meaning | Resend policy |
| --- | --- | --- |
| Preflight failure or explicit rejection | The attempt did not receive acceptance | Correct the cause before another attempt |
| `SendUncertainError` | Acceptance is unknown | Do not resend automatically |
| Success with a warning | The server accepted the message, but some later work failed | Do not resend the message |
| SMTP partial acceptance | Some recipients were accepted and others were rejected | Never resend to the whole recipient list |

## Confirmed findings

- **Gmail replies could fail after acceptance.** SQLite cache invalidation threw after send or mark-read. A local trigger reproduced this path.
- **Google authentication could replay an ambiguous send.** `OAuth2Client.request` can refresh and replay a `403 backendError` when credentials have no expiry, even with `retry: false`. A local protocol test reproduced two submissions from one call in both Node and Bun.
- **SMTP sends could fail after acceptance.** The Sent-copy step reloads credentials. A database read or JSON parse exception escaped that step. A local test changes stored credentials after SMTP acceptance and reproduces the exception.
- **Ambiguous failures looked ordinary.** Both clients exposed lost acknowledgements as generic API errors. Gmail draft sends also threw instead of returning error values.
- **IMAP failures could disappear.** ImapFlow returns `false` for some negative flag and delete responses. The caller ignored these results. Sent draft deletion errors also went unreported.
- **SMTP already avoided automatic resends.** Its non-pooled Nodemailer transport sends once. Gmail already excluded backend errors from application retries, but still retried quota rejections.

These are reproduced failure paths or source findings, not reports of duplicate mail in a real account.

## Current design

`GmailClient.submitMessage` owns Gmail send exceptions. Network failures, timeouts, server errors, and `backendError` become `SendUncertainError`. Explicit client rejections remain `ApiError` or `AuthError`, with the original cause.

Message and draft sends refresh authentication before submission, then call the Google HTTP transport directly with `retry: false`. They do not use `withRetry` or the OAuth request wrapper. A rejected request does not trigger an authentication replay. Removing quota retries is a conservative single-attempt policy, not a claim that quota responses caused duplicate delivery.

SMTP uses one Nodemailer send. Explicit negative SMTP responses and known pre-DATA validation failures remain ordinary errors. Other send exceptions become `SendUncertainError`, with the MIME Message-ID for investigation.

Nodemailer's `command: CONN` is not a reliable transaction phase. It also appears when the server disconnects after receiving DATA. The local socket test verifies this case.

After acceptance, Sent-copy and draft-cleanup failures produce warnings in the success result and stderr. These warnings remain visible through MCP. SMTP results include `accepted` and `rejected` recipients. Reply mark-read errors stay on the success result. Local cache invalidation logs its failure without rejecting the completed operation.

## Upstream comparison

Sources were read on **2026-11-26**.

| Client | Evidence | Relevant behavior |
| --- | --- | --- |
| Himalaya's email library, Pimalaya core | [Issue 46](https://github.com/pimalaya/core/issues/46), [fix 1927ff6](https://github.com/pimalaya/core/commit/1927ff6a335b67961419ce0e7f9359591934983d), [current SMTP source](https://github.com/pimalaya/core/blob/b3a9640a2b2e882f07655e711197b3dbd72ea176/email/src/smtp/mod.rs#L80) | Removes reconnect-and-resend after I/O errors. Uses one send with a timeout because acceptance can precede a lost response. |
| Himalaya | [Issue 629](https://github.com/pimalaya/himalaya/issues/629) | Reports successful iCloud delivery followed by a failed IMAP Sent-copy step. This is a concrete example of submission and bookkeeping having different outcomes. |
| Pimalaya core | [Send-and-save source](https://github.com/pimalaya/core/blob/b3a9640a2b2e882f07655e711197b3dbd72ea176/email/src/email/message/send/mod.rs#L22) | Still propagates a save-copy error after successful send. ZeLe keeps the acknowledged send successful instead. |
| NeoMutt | [SMTP source at 69f2588](https://github.com/neomutt/neomutt/blob/69f25882271a266ef5ff3d1495e4a408208425e8/send/smtp.c#L1245) | Sends DATA once. After successful DATA, it does not turn a QUIT write failure into a failed send. |
| Nodemailer 8.0.11 | [Single-shot transport](https://github.com/nodemailer/nodemailer/blob/v8.0.11/lib/smtp-transport/index.js) | Calls `connection.send` once and closes the connection. ZeLe does not use the pooled requeue path. |
| Google auth library, installed 11.2.0 | [Matching OAuth request source](https://github.com/googleapis/google-auth-library-nodejs/blob/a95b8272197f35453d1647eed85be475d51474c9/src/auth/oauth2client.ts) | Can replay `401` and `403` requests during authentication refresh independently of transport retries. ZeLe obtains headers first, then submits without this replay path. |

Himalaya also has [issue 693](https://github.com/pimalaya/himalaya/issues/693) about SMTP plus IMAP APPEND and Gmail duplicates. That report does not prove two external deliveries from ZeLe. Providers that save Sent automatically can still create duplicate Sent entries when ZeLe appends its own copy.

## Regression evidence

`zele/src/test-fixtures/send-safety.ts` runs in Node and Bun with real SDKs, loopback HTTP, TLS SMTP, and IMAP servers, plus a disposable SQLite database. OpenSSL creates a temporary test certificate. No real credentials or mailboxes are used.

It counts send requests for lost acknowledgements, Gmail backend errors including `403 backendError`, explicit rejection, and quota rejection. It exercises Gmail message and draft sends, reply mark-read and cache failures, SMTP partial acceptance, failed Sent APPEND, failed draft deletion, and a credential parse failure after acceptance.

Run the fixture through its isolated test:

```sh
cd zele
bun run test run src/gmail-client.test.ts src/imap-smtp-client.test.ts
```

## Remaining limits

- A process can die after submission but before it reports success. There is no durable outbox or idempotency ledger across separate invocations.
- A new invocation creates a new SMTP Message-ID. Repeating a send or sending a leftover draft can still create another message.
- SMTP Sent-copy failures can leave no searchable Sent record. A missing Sent entry does not prove non-delivery.
- SMTP recipient acceptance can be partial. A later bounce can also follow successful submission.
- Message-ID is a correlation value, not a portable server-side deduplication key.
- No exactly-once delivery guarantee is possible here. [RFC 5321 section 6.1](https://www.rfc-editor.org/rfc/rfc5321.html#section-6.1) describes the duplicate risk when the final acknowledgement is lost.

No schema or migration changes are needed.

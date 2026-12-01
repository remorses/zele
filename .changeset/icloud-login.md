---
'zele': minor
---

Add `zele login icloud` to connect iCloud Mail and Calendar with an email address and an app-specific password. The interactive flow shows https://account.apple.com/ and the steps to create the password, then configures and checks IMAP, SMTP, and CalDAV before saving the account.

Choose iCloud Mail from `zele login`, or run:

```sh
zele login icloud
```

For non-interactive use, pass `--email` and `--password`. Existing mail-only iCloud accounts can run login again to enable calendars.

Use the existing `zele cal` commands for iCloud calendars. CalDAV discovers account and calendar URLs automatically. With several calendars, select a calendar ID from `cal list` using `--calendar`, or read them all with `cal events --all`.

CalDAV updates preserve the original recurrence rules, alarms, exceptions, and provider-specific fields. Unsupported creation options return an error instead of being ignored. Failed calendar reads no longer report empty calendars or free time as success.

Expanded occurrences have distinct IDs and a `series_id`. Individual occurrence writes and whole-series time changes fail safely instead of modifying the wrong events. Adding attendees supplies a missing organizer. End-time changes remove `DURATION` when setting `DTEND`, and reminders-only collections are excluded.

SMTP connection checks require TLS before authentication. When providers share an email address, select the exact `email#appId` ID printed by `zele whoami` with `--account`.

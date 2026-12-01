---
'zele': patch
---

Distinguish uncertain mail delivery from a confirmed rejection. Gmail and SMTP sends now report `SendUncertainError` when a lost response or backend error leaves acceptance unknown. The error warns against automatic resends.

Gmail message and draft sends make one application attempt with transport retries disabled, including quota failures. Refresh authentication before submission, never by replaying a send after a response. This also prevents the Google auth library from resending an ambiguous `403 backendError`. Failed draft sends return errors as values instead of throwing.

Keep acknowledged sends successful when local cache invalidation or credential reload fails. Report rejected SMTP recipients, failed Sent copies, and leftover sent drafts without asking callers to resend. Recognize negative IMAP flag and deletion results as failures instead of silently ignoring them.

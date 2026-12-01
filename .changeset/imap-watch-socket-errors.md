---
'zele': patch
---

Keep IMAP commands and long-running `mail watch` processes from crashing on asynchronous socket errors such as `EADDRNOTAVAIL`. Handle connection error events in mail operations and login checks, log the original error, and close failed connections before retrying.

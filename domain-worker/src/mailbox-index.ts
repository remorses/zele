// Pure rules of the mailbox index: how an R2 key listing becomes IMAP UIDs, and how flags change.
// The Mailbox Durable Object (mailbox.ts) applies the results; nothing here does I/O.

import type { CloudflareFolder } from '../../zele/src/mail-keys.ts'

export type Listed = { stamp: string; key: string; size: number }
export type Known = { uid: number; stamp: string; modseq: number }
export type SyncPlan = { add: Listed[]; remove: number[] }

export const FLAG_SEEN = '\\Seen'
export const FLAG_DELETED = '\\Deleted'
export const FLAG_DRAFT = '\\Draft'
/** \\Recent is session state in IMAP, never stored. */
const SYSTEM_FLAGS = new Set(['\\seen', '\\answered', '\\flagged', '\\deleted', '\\draft'])
const KEYWORD_PATTERN = /^[A-Za-z0-9$_.+-]{1,64}$/

/**
 * What a folder index must change to match an R2 listing taken at index modseq `listedAt`.
 * add: listed messages the index does not know, oldest first (stamps count down), so UIDs grow with arrival.
 *   A stamp expunged after the listing started is skipped: the listing can still show a key that is gone.
 * remove: UIDs whose message is not listed. Only a full listing proves absence, and a row changed
 *   after the listing started is kept: it may have been added while the listing ran.
 */
export function planSync({ listed, known, expungedSince, listedAt, full }: {
  listed: Listed[]
  known: Known[]
  /** Stamps removed from the index after modseq listedAt. */
  expungedSince: Set<string>
  listedAt: number
  full: boolean
}): SyncPlan {
  const knownStamps = new Set(known.map((row) => row.stamp))
  const add = listed
    .filter((item) => !knownStamps.has(item.stamp) && !expungedSince.has(item.stamp))
    .sort((a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : 0))
  if (!full) return { add, remove: [] }
  const listedStamps = new Set(listed.map((item) => item.stamp))
  const remove = known.filter((row) => !listedStamps.has(row.stamp) && row.modseq <= listedAt).map((row) => row.uid)
  return { add, remove }
}

/**
 * Flags of a message the index sees for the first time. Mail already there when IMAP is turned on
 * counts as read, like in the CLI. Later, only new inbox mail is unread.
 */
export function discoveredFlags({ folder, firstSync }: { folder: CloudflareFolder; firstSync: boolean }): string[] {
  if (folder === 'drafts') return [FLAG_DRAFT, FLAG_SEEN]
  if (folder === 'inbox' && !firstSync) return []
  return [FLAG_SEEN]
}

/** Canonical spelling of a storable flag: system flags like \\Seen, keywords as given. Null when not storable. */
export function normalizeFlag(flag: string): string | null {
  if (flag.startsWith('\\')) {
    const lower = flag.toLowerCase()
    return SYSTEM_FLAGS.has(lower) ? '\\' + lower[1]!.toUpperCase() + lower.slice(2) : null
  }
  return KEYWORD_PATTERN.test(flag) ? flag : null
}

/** New flag list after a STORE. Flags that cannot be stored are dropped. Sorted, so equal sets compare equal. */
export function applyFlags({ current, mode, flags }: { current: string[]; mode: 'add' | 'remove' | 'replace'; flags: string[] }): string[] {
  const wanted = flags.flatMap((flag) => normalizeFlag(flag) ?? [])
  const next = new Set(mode === 'replace' ? [] : current)
  for (const flag of wanted) {
    if (mode === 'remove') next.delete(flag)
    else next.add(flag)
  }
  return [...next].sort()
}

export function encodeFlags(flags: string[]): string {
  return flags.join(' ')
}

export function decodeFlags(stored: string): string[] {
  return stored === '' ? [] : stored.split(' ')
}

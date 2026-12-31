// Mailbox: the IMAP index of one mailbox (one address), in a SQLite Durable Object.
//
//   R2 keeps the messages (source of truth). This object only keeps what IMAP needs on top:
//   a UID per message that grows per folder, flags, and a modseq so a poll returns only changes.
//
//   Worker (worker.ts) ── reads and writes message bytes in R2
//          └─ RPC ─────► Mailbox ── index rows; lists R2 keys to find mail that email() or the CLI wrote
//
// Explicit Seen changes live in R2, so the next call can rebuild the index
// from R2 with a new UIDVALIDITY (other flags are lost, mail apps download the mailbox again).
// See docs/imap-gateway.md.

import { DurableObject } from 'cloudflare:workers'
import { CLOUDFLARE_FOLDERS, decodeKeyIndex, isStamp, seenBody, seenPrefix, unreadFromSize, folderPrefix, parseObjectKey, stampTime, type CloudflareFolder } from '../../zele/src/mail-keys.ts'
import { FLAG_DELETED, FLAG_SEEN, applyFlags, decodeFlags, discoveredFlags, encodeFlags, planSync, type Listed } from './mailbox-index.ts'

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS Folder (
    name TEXT PRIMARY KEY, uidValidity INTEGER NOT NULL, uidNext INTEGER NOT NULL, highestModseq INTEGER NOT NULL,
    total INTEGER NOT NULL, unseen INTEGER NOT NULL, syncedAt INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS Message (
    folder TEXT NOT NULL, uid INTEGER NOT NULL, stamp TEXT NOT NULL, key TEXT NOT NULL, size INTEGER NOT NULL,
    flags TEXT NOT NULL, modseq INTEGER NOT NULL, PRIMARY KEY (folder, uid)
  ) WITHOUT ROWID;
  CREATE UNIQUE INDEX IF NOT EXISTS MessageStamp ON Message (folder, stamp);
  CREATE INDEX IF NOT EXISTS MessageModseq ON Message (folder, modseq);
  CREATE TABLE IF NOT EXISTS Expunged (
    folder TEXT NOT NULL, uid INTEGER NOT NULL, stamp TEXT NOT NULL, modseq INTEGER NOT NULL, PRIMARY KEY (folder, uid)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS ExpungedModseq ON Expunged (folder, modseq);
  CREATE TABLE IF NOT EXISTS Delivery (
    messageId TEXT NOT NULL, recipient TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (messageId, recipient)
  ) WITHOUT ROWID;
`

/** A poll lists only this many of the newest keys of a folder: one R2 call that finds new mail. */
const TOP_CHECK_KEYS = 50
/**
 * A full compare with R2 finds what the CLI moved or deleted. It reads every index row of the folder, and
 * Workers Free allows 5 million rows read per day, so it runs rarely.
 */
const FULL_SYNC_INTERVAL_MS = 60 * 60_000
const R2_LIST_PAGE = 1000
const MARKS_PER_POLL = 250
export const SNAPSHOT_PAGE = 5000
/** SQLite in Durable Objects allows 100 bound parameters per query. */
const SQL_PARAM_CHUNK = 50
/** An index nobody used for this long is deleted (storage is billed). It is rebuilt from R2 on the next call. */
const INDEX_TTL_MS = 90 * 24 * 60 * 60_000
const ALARM_REFRESH_MS = 24 * 60 * 60_000
/** How long a delivery of a Message-ID to a recipient blocks a second one. */
const DELIVERY_TTL_MS = 7 * 24 * 60 * 60_000

export type Scope = { domain: string; mailbox: string }
export type Folder = { name: CloudflareFolder; uidValidity: number; uidNext: number; highestModseq: number; total: number; unseen: number }
export type Entry = { uid: number; size: number; date: string; flags: string[]; modseq: number }
export type Located = { uid: number; stamp: string; key: string; size: number; flags: string[] }
/** sending: a submit holds the claim now. sent: Cloudflare accepted it. uncertain: acceptance is unknown. */
export type DeliveryState = 'sending' | 'sent' | 'uncertain'
export type DeliveryOutcome = 'sent' | 'uncertain' | 'refused'

type FolderRow = Folder & { syncedAt: number }
type MessageRow = { uid: number; stamp: string; key: string; size: number; flags: string; modseq: number }

/** One change of a folder. Every row it touches gets the same new modseq; the folder row is saved at the end. */
type FolderChange = {
  insert(item: Listed, flags: string[]): number
  remove(uid: number): boolean
  setFlags(uid: number, flags: string[]): void
}

function toFolder({ syncedAt: _syncedAt, ...folder }: FolderRow): Folder {
  return folder
}

function toEntry(row: MessageRow): Entry {
  return { uid: row.uid, size: row.size, date: stampTime(row.stamp).toISOString(), flags: decodeFlags(row.flags), modseq: row.modseq }
}

function toLocated(row: MessageRow): Located {
  return { uid: row.uid, stamp: row.stamp, key: row.key, size: row.size, flags: decodeFlags(row.flags) }
}

function chunks<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size))
}

export class Mailbox extends DurableObject<Env> {
  private readonly sql: SqlStorage
  private schemaReady = false
  // R2 awaits release the Durable Object input gate. Order polls and STORE, including no-op STORE.
  private pending = Promise.resolve()

  private ordered<T>(run: () => Promise<T>): Promise<T> {
    const next = this.pending.then(run)
    this.pending = next.then(() => {}, () => {})
    return next
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
  }

  // ── RPC, called by worker.ts ──

  /** Every folder, or only one (IMAP STATUS), each brought up to date with R2 first. */
  async folders({ scope, folder }: { scope: Scope; folder?: CloudflareFolder }): Promise<Folder[]> {
    await this.open()
    const wanted = folder ? [folder] : [...CLOUDFLARE_FOLDERS]
    await this.sync({ scope, wanted })
    return wanted.map((name) => toFolder(this.folderRow(name)))
  }

  /**
   * Entries changed after modseq since (all entries when since is 0) with uid > after, at most
   * SNAPSHOT_PAGE, and the uids removed after since. A caller that pages must keep the
   * highestModseq of the first page as its next since: later pages can include newer changes.
   */
  async snapshot({ scope, folder, since, after = 0 }: { scope: Scope; folder: CloudflareFolder; since: number; after?: number }) {
    await this.open()
    await this.sync({ scope, wanted: [folder] })
    const query = since === 0
      ? 'SELECT uid, stamp, key, size, flags, modseq FROM Message WHERE folder = ? AND modseq > ? AND uid > ? ORDER BY uid LIMIT ?'
      : 'SELECT uid, stamp, key, size, flags, modseq FROM Message INDEXED BY MessageModseq WHERE folder = ? AND modseq > ? AND uid > ? ORDER BY uid LIMIT ?'
    const rows = this.sql.exec<MessageRow>(query, folder, since, after, SNAPSHOT_PAGE + 1).toArray()
    const gone = since > 0 && after === 0
      ? this.sql.exec<{ uid: number }>('SELECT uid FROM Expunged INDEXED BY ExpungedModseq WHERE folder = ? AND modseq > ? ORDER BY uid', folder, since).toArray().map((row) => row.uid)
      : []
    return { folder: toFolder(this.folderRow(folder)), changed: rows.slice(0, SNAPSHOT_PAGE).map(toEntry), gone, more: rows.length > SNAPSHOT_PAGE }
  }

  async flags(input: { scope: Scope; folder: CloudflareFolder; uids: number[]; mode: 'add' | 'remove' | 'replace'; flags: string[] }): Promise<Folder> {
    await this.open()
    return this.ordered(() => this.storeFlags(input))
  }

  private async storeFlags({ scope, folder, uids, mode, flags }: Parameters<Mailbox['flags']>[0]) {
    // An explicit STORE wins even if SQLite has not yet observed a CLI mark. Other flags never write Seen.
    const seen = flags.some((flag) => flag.toLowerCase() === FLAG_SEEN.toLowerCase())
    if (seen || mode === 'replace') {
      const body = seenBody(mode === 'remove' || !seen)
      const prefix = seenPrefix(scope)
      for (const batch of chunks(this.rowsByUid({ folder, uids }), SQL_PARAM_CHUNK)) {
        await Promise.all(batch.map((row) => this.env.MAIL.put(prefix + row.stamp, body)))
      }
    }
    return this.ctx.storage.transactionSync(() => {
      const rows = this.rowsByUid({ folder, uids })
      this.change(folder, (change) => {
        for (const row of rows) {
          const next = applyFlags({ current: decodeFlags(row.flags), mode, flags })
          if (encodeFlags(next) !== row.flags) change.setFlags(row.uid, next)
        }
      })
      return toFolder(this.folderRow(folder))
    })
  }

  /** Index rows of the given uids: where their bytes are in R2, and their flags. */
  async locate({ folder, uids }: { folder: CloudflareFolder; uids: number[] }): Promise<Located[]> {
    await this.open()
    return this.rowsByUid({ folder, uids }).map(toLocated)
  }

  /** At most limit messages flagged \Deleted, lowest uids first, for EXPUNGE. With uids: only among those. */
  async locateDeleted({ folder, uids, limit }: { folder: CloudflareFolder; uids?: number[]; limit: number }): Promise<Located[]> {
    await this.open()
    if (uids) return this.rowsByUid({ folder, uids }).map(toLocated).filter((row) => row.flags.includes(FLAG_DELETED)).slice(0, limit)
    // Flags are stored space-separated, so a padded search matches the whole flag only.
    const rows = this.sql.exec<MessageRow>(
      "SELECT uid, stamp, key, size, flags, modseq FROM Message WHERE folder = ? AND instr(' ' || flags || ' ', ?) > 0 ORDER BY uid LIMIT ?",
      folder, ` ${FLAG_DELETED} `, limit,
    ).toArray()
    return rows.map(toLocated)
  }

  /** Indexes a message the Worker just wrote to R2. Returns the uid it already has when a sync found it first. */
  async add({ folder, item, flags }: { folder: CloudflareFolder; item: Listed; flags: string[] }): Promise<{ uid: number; uidValidity: number }> {
    await this.open()
    return this.ctx.storage.transactionSync(() => {
      const uid = this.change(folder, (change) => this.upsert({ folder, change, item, flags }))
      return { uid, uidValidity: this.folderRow(folder).uidValidity }
    })
  }

  /** A stale UID or interrupted move can leave another copy with the same stamp. */
  async cleanupMarks({ scope, folder, keys }: { scope: Scope; folder: CloudflareFolder; keys: string[] }) {
    const unused: string[] = []
    for (const batch of chunks(keys, SQL_PARAM_CHUNK)) {
      await Promise.all(batch.map(async (key) => {
        const parsed = parseObjectKey(key)
        if (!parsed) return
        // Both CLI and IMAP moves keep the entire suffix, so cheap HEAD requests suffice.
        for (const other of CLOUDFLARE_FOLDERS) {
          if (other === folder) continue
          const prefix = folderPrefix({ ...scope, folder: other })
          if (await this.env.MAIL.head(prefix + parsed.stamp + '.' + parsed.index)) return
        }
        unused.push(seenPrefix(scope) + parsed.stamp)
      }))
    }
    if (unused.length) await this.env.MAIL.delete(unused)
  }

  /** Drops messages the Worker deleted from R2. Returns the uids that were indexed. */
  async remove({ folder, uids }: { folder: CloudflareFolder; uids: number[] }): Promise<number[]> {
    await this.open()
    return this.ctx.storage.transactionSync(() => this.change(folder, (change) => uids.filter((uid) => change.remove(uid))))
  }

  /**
   * After the Worker copied messages to another folder in R2 (and deleted the originals unless copy):
   * gives them UIDs in the destination and, for a move, drops the source rows. \Deleted is not carried over.
   * flags are the ones locate() returned: a sync that runs during the R2 copy can already have dropped
   * the source row, and the flags must not be lost with it. A row that still exists has the newer flags.
   */
  async transfer(input: { scope: Scope; folder: CloudflareFolder; to: CloudflareFolder; items: Array<{ uid: number; item: Listed; flags: string[] }>; copy: boolean }) {
    await this.open()
    return this.ordered(() => this.finishTransfer(input))
  }

  private async finishTransfer({ scope, folder, to, items, copy }: Parameters<Mailbox['transfer']>[0]) {
    // STORE can finish between locate and transfer. A copy already owns its independent marker.
    const overrides = new Map<string, boolean>()
    if (!copy) await this.readMarks({ scope, stamps: items.map(({ item }) => item.stamp), overrides })
    return this.ctx.storage.transactionSync(() => {
      const sources = new Map(this.rowsByUid({ folder, uids: items.map((entry) => entry.uid) }).map((row) => [row.uid, row]))
      const pairs = this.change(to, (change) =>
        items.map(({ uid, item, flags: located }): [number, number] => {
          const source = sources.get(uid)
          const current = (source ? decodeFlags(source.flags) : located).filter((flag) => flag !== FLAG_DELETED)
          const unread = overrides.get(item.stamp) ?? !located.includes(FLAG_SEEN)
          const flags = applyFlags({ current, mode: unread ? 'remove' : 'add', flags: [FLAG_SEEN] })
          return [uid, this.upsert({ folder: to, change, item, flags })]
        }),
      )
      if (!copy) this.change(folder, (change) => items.forEach(({ uid }) => change.remove(uid)))
      return { uidValidity: this.folderRow(to).uidValidity, pairs }
    })
  }

  /**
   * Claims the delivery of one message to each recipient, for one submit. For every recipient: null when the
   * claim is new (this submit sends), else the state an earlier submit left (this submit must not send).
   * A (Message-ID, recipient) pair is claimed once, so one mail reaches one recipient at most once, while a
   * mail app can still send the same message to more recipients in a later transaction.
   */
  async claimSend({ messageId, recipients }: { messageId: string; recipients: string[] }): Promise<Array<{ recipient: string; earlier: DeliveryState | null }>> {
    await this.open()
    const now = Date.now()
    return this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM Delivery WHERE at < ?', now - DELIVERY_TTL_MS)
      return recipients.map((recipient) => {
        const earlier = this.sql.exec<{ state: DeliveryState }>('SELECT state FROM Delivery WHERE messageId = ? AND recipient = ?', messageId, recipient).toArray()[0]
        if (earlier) return { recipient, earlier: earlier.state }
        this.sql.exec('INSERT INTO Delivery (messageId, recipient, state, at) VALUES (?, ?, ?, ?)', messageId, recipient, 'sending', now)
        return { recipient, earlier: null }
      })
    })
  }

  /**
   * Ends claims. refused: Cloudflare took nothing for that recipient, so it may be tried again.
   * uncertain stays claimed: a retry could deliver a mail twice that did in fact arrive.
   */
  async settleSend({ messageId, results }: { messageId: string; results: Array<{ recipient: string; outcome: DeliveryOutcome }> }): Promise<void> {
    await this.open()
    this.ctx.storage.transactionSync(() => {
      for (const { recipient, outcome } of results) {
        if (outcome === 'refused') this.sql.exec('DELETE FROM Delivery WHERE messageId = ? AND recipient = ?', messageId, recipient)
        else this.sql.exec('UPDATE Delivery SET state = ? WHERE messageId = ? AND recipient = ?', outcome, messageId, recipient)
      }
    })
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll()
    this.schemaReady = false
  }

  // ── Internals ──

  /** Creates the tables after a start or a deleteAll, and keeps the expiry alarm INDEX_TTL_MS ahead. */
  private async open() {
    if (!this.schemaReady) {
      this.sql.exec(SCHEMA)
      this.schemaReady = true
    }
    const alarm = await this.ctx.storage.getAlarm()
    const now = Date.now()
    if (alarm === null || alarm - now < INDEX_TTL_MS - ALARM_REFRESH_MS) await this.ctx.storage.setAlarm(now + INDEX_TTL_MS)
  }

  private folderRow(folder: CloudflareFolder): FolderRow {
    const existing = this.sql.exec<FolderRow>('SELECT name, uidValidity, uidNext, highestModseq, total, unseen, syncedAt FROM Folder WHERE name = ?', folder).toArray()[0]
    if (existing) return existing
    // UIDVALIDITY is the creation time in seconds: a rebuilt index gets a new one, so mail apps drop their cached UIDs.
    const row: FolderRow = { name: folder, uidValidity: Math.floor(Date.now() / 1000), uidNext: 1, highestModseq: 0, total: 0, unseen: 0, syncedAt: 0 }
    this.sql.exec('INSERT INTO Folder (name, uidValidity, uidNext, highestModseq, total, unseen, syncedAt) VALUES (?, ?, ?, ?, ?, ?, ?)', row.name, row.uidValidity, row.uidNext, row.highestModseq, row.total, row.unseen, row.syncedAt)
    return row
  }

  private rowsByUid({ folder, uids }: { folder: CloudflareFolder; uids: number[] }): MessageRow[] {
    return chunks(uids, SQL_PARAM_CHUNK).flatMap((chunk) =>
      this.sql.exec<MessageRow>(`SELECT uid, stamp, key, size, flags, modseq FROM Message WHERE folder = ? AND uid IN (${chunk.map(() => '?').join(',')}) ORDER BY uid`, folder, ...chunk).toArray(),
    )
  }

  /**
   * Runs one change of a folder. Must run inside transactionSync or with no await around it,
   * so the rows and the folder counters change together.
   */
  private change<T>(folder: CloudflareFolder, run: (change: FolderChange) => T): T {
    const row = this.folderRow(folder)
    const modseq = row.highestModseq + 1
    let changed = false
    const isSeen = (flags: string) => decodeFlags(flags).includes(FLAG_SEEN)
    const result = run({
      insert: (item, flags) => {
        const uid = row.uidNext++
        const stored = encodeFlags([...flags].sort())
        this.sql.exec('INSERT INTO Message (folder, uid, stamp, key, size, flags, modseq) VALUES (?, ?, ?, ?, ?, ?, ?)', folder, uid, item.stamp, item.key, item.size, stored, modseq)
        row.total++
        if (!isSeen(stored)) row.unseen++
        changed = true
        return uid
      },
      remove: (uid) => {
        const existing = this.sql.exec<MessageRow>('SELECT uid, stamp, key, size, flags, modseq FROM Message WHERE folder = ? AND uid = ?', folder, uid).toArray()[0]
        if (!existing) return false
        this.sql.exec('DELETE FROM Message WHERE folder = ? AND uid = ?', folder, uid)
        this.sql.exec('INSERT OR REPLACE INTO Expunged (folder, uid, stamp, modseq) VALUES (?, ?, ?, ?)', folder, uid, existing.stamp, modseq)
        row.total--
        if (!isSeen(existing.flags)) row.unseen--
        changed = true
        return true
      },
      setFlags: (uid, flags) => {
        const existing = this.sql.exec<MessageRow>('SELECT uid, stamp, key, size, flags, modseq FROM Message WHERE folder = ? AND uid = ?', folder, uid).toArray()[0]
        if (!existing) return
        const stored = encodeFlags(flags)
        this.sql.exec('UPDATE Message SET flags = ?, modseq = ? WHERE folder = ? AND uid = ?', stored, modseq, folder, uid)
        row.unseen += Number(isSeen(existing.flags)) - Number(isSeen(stored))
        changed = true
      },
    })
    if (changed) {
      this.sql.exec('UPDATE Folder SET uidNext = ?, highestModseq = ?, total = ?, unseen = ? WHERE name = ?', row.uidNext, modseq, row.total, row.unseen, folder)
    }
    return result
  }

  /** The uid of the message with this stamp: the existing row (flags replaced), or a new one. */
  private upsert({ folder, change, item, flags }: { folder: CloudflareFolder; change: FolderChange; item: Listed; flags: string[] }): number {
    const existing = this.sql.exec<{ uid: number }>('SELECT uid FROM Message WHERE folder = ? AND stamp = ?', folder, item.stamp).toArray()[0]
    if (!existing) return change.insert(item, flags)
    change.setFlags(existing.uid, [...flags].sort())
    return existing.uid
  }

  /** Export v7 unseen rows before discovery can remove them. Never overwrite a newer CLI mark. */
  private async exportLegacy(scope: Scope) {
    const kv = this.ctx.storage.kv
    const cursor = kv.get<{ folder: string; uid: number } | null>('legacy-seen')
    if (cursor === null) return
    const rows = this.sql.exec<{ folder: string; uid: number; stamp: string; key: string }>(
      "SELECT folder, uid, stamp, key FROM Message WHERE (folder, uid) > (?, ?) AND instr(' ' || flags || ' ', ?) = 0 ORDER BY folder, uid LIMIT ?",
      cursor?.folder ?? '', cursor?.uid ?? 0, ` ${FLAG_SEEN} `, SQL_PARAM_CHUNK,
    ).toArray()
    const prefix = seenPrefix(scope)
    await Promise.all(rows.map(async (row) => {
      if (decodeKeyIndex(parseObjectKey(row.key)?.index ?? '').u === 1) return
      await this.env.MAIL.put(prefix + row.stamp, seenBody(true), { onlyIf: { etagDoesNotMatch: '*' } })
    }))
    const last = rows.at(-1)
    kv.put('legacy-seen', last && rows.length === SQL_PARAM_CHUNK ? { folder: last.folder, uid: last.uid } : null)
  }

  private async readMarks({ scope, stamps, overrides }: { scope: Scope; stamps: string[]; overrides: Map<string, boolean> }) {
    const prefix = seenPrefix(scope)
    for (const batch of chunks(stamps, SQL_PARAM_CHUNK)) {
      await Promise.all(batch.map(async (stamp) => {
        const marker = await this.env.MAIL.head(prefix + stamp)
        const unread = unreadFromSize(marker?.size)
        if (unread !== undefined) overrides.set(stamp, unread)
      }))
    }
  }

  private sync({ scope, wanted }: { scope: Scope; wanted: CloudflareFolder[] }) {
    return this.ordered(async () => {
      await this.exportLegacy(scope)
      const migrated = this.ctx.storage.kv.get('legacy-seen') === null
      const due = wanted.filter((folder) => {
        const { syncedAt } = this.folderRow(folder)
        return syncedAt === 0 || (migrated && Date.now() - syncedAt > FULL_SYNC_INTERVAL_MS)
      })
      const full = due.length > 0
      const prefix = seenPrefix(scope)
      const overrides = new Map<string, boolean>()
      // Rebuilds need every override. Ordinary polls rotate one page per folder, even after eviction.
      const scans = new Map<string, CloudflareFolder[]>()
      for (const folder of wanted) {
        const after = full ? '' : this.ctx.storage.kv.get<string>('marks:' + folder) ?? ''
        const group = scans.get(after) ?? []
        group.push(folder)
        scans.set(after, group)
      }
      for (const [after, folders] of scans) {
        let startAfter = after || undefined
        let more = false
        do {
          const page = await this.env.MAIL.list({ prefix, startAfter, limit: full ? R2_LIST_PAGE : MARKS_PER_POLL })
          for (const object of page.objects) {
            const stamp = object.key.slice(prefix.length)
            const unread = unreadFromSize(object.size)
            if (isStamp(stamp) && unread !== undefined) overrides.set(stamp, unread)
          }
          more = page.truncated
          startAfter = page.objects.at(-1)?.key
        } while (full && more && startAfter)
        await Promise.all(folders.map((folder) => this.refresh({ scope, folder, overrides, full: due.includes(folder), partial: more || !!after })))
        const next = more ? startAfter : undefined
        for (const folder of folders) {
          if (next) this.ctx.storage.kv.put('marks:' + folder, next)
          else if (after || full) this.ctx.storage.kv.delete('marks:' + folder)
        }
      }
    })
  }

  private async listKeys({ scope, folder, top }: { scope: Scope; folder: CloudflareFolder; top: boolean }): Promise<Listed[]> {
    const prefix = folderPrefix({ ...scope, folder })
    const listed: Listed[] = []
    let cursor: string | undefined
    while (true) {
      const page = await this.env.MAIL.list({ prefix, limit: top ? TOP_CHECK_KEYS : R2_LIST_PAGE, cursor })
      for (const object of page.objects) {
        const parsed = parseObjectKey(object.key)
        if (parsed) listed.push({ stamp: parsed.stamp, key: object.key, size: object.size })
      }
      if (top || !page.truncated) return listed
      cursor = page.cursor
    }
  }

  /**
   * Brings the index of a folder up to date with R2: a full compare when the last one is older than
   * FULL_SYNC_INTERVAL_MS, else only the newest keys. Other calls can run while R2 is listed, so the
   * plan is made and applied after the listing, in one synchronous step (see planSync).
   */
  private async refresh({ scope, folder, overrides, full, partial }: { scope: Scope; folder: CloudflareFolder; overrides: Map<string, boolean>; full: boolean; partial: boolean }) {
    const listedAt = this.folderRow(folder).highestModseq
    const listed = await this.listKeys({ scope, folder, top: !full })
    if (partial && listed.length) {
      // New arrivals and CLI moves must have the right flag on first discovery.
      const stamps = listed.map((item) => item.stamp)
      const indexed = this.sql.exec<{ stamp: string }>(
        `SELECT stamp FROM Message WHERE folder = ? AND stamp IN (${stamps.map(() => '?').join(',')})`, folder, ...stamps,
      ).toArray()
      const known = new Set(indexed.map((row) => row.stamp))
      await this.readMarks({ scope, stamps: stamps.filter((stamp) => !known.has(stamp) && !overrides.has(stamp)), overrides })
    }
    // Keep old rows until their flags have been exported, even after a CLI move.
    const canRemove = full && this.ctx.storage.kv.get('legacy-seen') === null

    this.ctx.storage.transactionSync(() => {
      const known = full
        ? this.sql.exec<{ uid: number; stamp: string; modseq: number }>('SELECT uid, stamp, modseq FROM Message WHERE folder = ?', folder).toArray()
        : chunks(listed.map((item) => item.stamp), SQL_PARAM_CHUNK).flatMap((chunk) =>
            this.sql.exec<{ uid: number; stamp: string; modseq: number }>(`SELECT uid, stamp, modseq FROM Message WHERE folder = ? AND stamp IN (${chunk.map(() => '?').join(',')})`, folder, ...chunk).toArray(),
          )
      const expungedSince = new Set(
        this.sql.exec<{ stamp: string }>('SELECT stamp FROM Expunged INDEXED BY ExpungedModseq WHERE folder = ? AND modseq > ?', folder, listedAt).toArray().map((row) => row.stamp),
      )
      const plan = planSync({ listed, known, expungedSince, listedAt, full: canRemove })
      const changed = [...overrides.keys()]
      this.change(folder, (change) => {
        for (const batch of chunks(changed, SQL_PARAM_CHUNK)) {
          const rows = this.sql.exec<{ uid: number; stamp: string; flags: string }>(
            `SELECT uid, stamp, flags FROM Message WHERE folder = ? AND stamp IN (${batch.map(() => '?').join(',')}) AND modseq <= ?`,
            folder, ...batch, listedAt,
          )
          for (const row of rows.toArray()) {
            const current = decodeFlags(row.flags)
            const unread = overrides.get(row.stamp)
            if (current.includes(FLAG_SEEN) !== unread) continue
            change.setFlags(row.uid, applyFlags({ current, mode: unread ? 'remove' : 'add', flags: [FLAG_SEEN] }))
          }
        }
        for (const item of plan.add) {
          const unread = overrides.get(item.stamp) ?? decodeKeyIndex(parseObjectKey(item.key)?.index ?? '').u === 1
          change.insert(item, discoveredFlags({ folder, unread }))
        }
        for (const uid of plan.remove) change.remove(uid)
      })
      if (full) this.sql.exec('UPDATE Folder SET syncedAt = ? WHERE name = ?', Date.now(), folder)
    })
  }
}

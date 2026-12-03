// Mailbox: the IMAP index of one mailbox (one address), in a SQLite Durable Object.
//
//   R2 keeps the messages (source of truth). This object only keeps what IMAP needs on top:
//   a UID per message that grows per folder, flags, and a modseq so a poll returns only changes.
//
//   Worker (worker.ts) ── reads and writes message bytes in R2
//          └─ RPC ─────► Mailbox ── index rows; lists R2 keys to find mail that email() or the CLI wrote
//
// The object never writes to R2. It can be deleted at any time: the next call rebuilds the index
// from R2 with a new UIDVALIDITY (flags are lost, mail apps download the mailbox again).
// See docs/imap-gateway.md.

import { DurableObject } from 'cloudflare:workers'
import { CLOUDFLARE_FOLDERS, folderPrefix, parseObjectKey, stampTime, type CloudflareFolder } from '../../zele/src/mail-keys.ts'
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
  CREATE TABLE IF NOT EXISTS Submission (messageId TEXT PRIMARY KEY, state TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
`

/** A poll lists only this many of the newest keys of a folder: one R2 call that finds new mail. */
const TOP_CHECK_KEYS = 50
/** A full compare with R2 finds what the CLI moved or deleted. It reads every index row, so it runs rarely. */
const FULL_SYNC_INTERVAL_MS = 15 * 60_000
const R2_LIST_PAGE = 1000
export const SNAPSHOT_PAGE = 5000
/** SQLite in Durable Objects allows 100 bound parameters per query. */
const SQL_PARAM_CHUNK = 50
/** An index nobody used for this long is deleted (storage is billed). It is rebuilt from R2 on the next call. */
const INDEX_TTL_MS = 90 * 24 * 60 * 60_000
const ALARM_REFRESH_MS = 24 * 60 * 60_000
/** How long a submitted Message-ID blocks a second submit. */
const SUBMISSION_TTL_MS = 7 * 24 * 60 * 60_000

export type Scope = { domain: string; mailbox: string }
export type Folder = { name: CloudflareFolder; uidValidity: number; uidNext: number; highestModseq: number; total: number; unseen: number }
export type Entry = { uid: number; key: string; size: number; date: string; flags: string[]; modseq: number }
export type Located = { uid: number; stamp: string; key: string; size: number; flags: string[] }
/** sending: a submit holds the claim now. sent: Cloudflare accepted it. uncertain: acceptance is unknown. */
export type SubmissionState = 'sending' | 'sent' | 'uncertain'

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
  return { uid: row.uid, key: row.key, size: row.size, date: stampTime(row.stamp).toISOString(), flags: decodeFlags(row.flags), modseq: row.modseq }
}

function chunks<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size))
}

export class Mailbox extends DurableObject<Env> {
  private readonly sql: SqlStorage
  private schemaReady = false

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
  }

  // ── RPC, called by worker.ts ──

  async folders({ scope }: { scope: Scope }): Promise<Folder[]> {
    await this.open()
    // The five R2 listings run together; each folder's index change is its own synchronous step.
    await Promise.all(CLOUDFLARE_FOLDERS.map((folder) => this.refresh({ scope, folder })))
    return CLOUDFLARE_FOLDERS.map((folder) => toFolder(this.folderRow(folder)))
  }

  /**
   * Entries changed after modseq since (all entries when since is 0) with uid > after, at most
   * SNAPSHOT_PAGE, and the uids removed after since. A caller that pages must keep the
   * highestModseq of the first page as its next since: later pages can include newer changes.
   */
  async snapshot({ scope, folder, since, after = 0 }: { scope: Scope; folder: CloudflareFolder; since: number; after?: number }) {
    await this.open()
    await this.refresh({ scope, folder })
    const query = since === 0
      ? 'SELECT uid, stamp, key, size, flags, modseq FROM Message WHERE folder = ? AND modseq > ? AND uid > ? ORDER BY uid LIMIT ?'
      : 'SELECT uid, stamp, key, size, flags, modseq FROM Message INDEXED BY MessageModseq WHERE folder = ? AND modseq > ? AND uid > ? ORDER BY uid LIMIT ?'
    const rows = this.sql.exec<MessageRow>(query, folder, since, after, SNAPSHOT_PAGE + 1).toArray()
    const gone = since > 0 && after === 0
      ? this.sql.exec<{ uid: number }>('SELECT uid FROM Expunged INDEXED BY ExpungedModseq WHERE folder = ? AND modseq > ? ORDER BY uid', folder, since).toArray().map((row) => row.uid)
      : []
    return { folder: toFolder(this.folderRow(folder)), changed: rows.slice(0, SNAPSHOT_PAGE).map(toEntry), gone, more: rows.length > SNAPSHOT_PAGE }
  }

  async flags({ folder, uids, mode, flags }: { folder: CloudflareFolder; uids: number[]; mode: 'add' | 'remove' | 'replace'; flags: string[] }): Promise<Folder> {
    await this.open()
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

  /** Index rows of the given uids, or of every message flagged \Deleted (for EXPUNGE). */
  async locate({ folder, uids, deletedOnly = false }: { folder: CloudflareFolder; uids?: number[]; deletedOnly?: boolean }): Promise<Located[]> {
    await this.open()
    const rows = uids
      ? this.rowsByUid({ folder, uids })
      : this.sql.exec<MessageRow>('SELECT uid, stamp, key, size, flags, modseq FROM Message WHERE folder = ? ORDER BY uid', folder).toArray()
    return rows
      .map((row) => ({ uid: row.uid, stamp: row.stamp, key: row.key, size: row.size, flags: decodeFlags(row.flags) }))
      .filter((row) => !deletedOnly || row.flags.includes(FLAG_DELETED))
  }

  /** Indexes a message the Worker just wrote to R2. Returns the uid it already has when a sync found it first. */
  async add({ folder, item, flags }: { folder: CloudflareFolder; item: Listed; flags: string[] }): Promise<{ uid: number; uidValidity: number }> {
    await this.open()
    return this.ctx.storage.transactionSync(() => {
      const uid = this.change(folder, (change) => this.upsert({ folder, change, item, flags }))
      return { uid, uidValidity: this.folderRow(folder).uidValidity }
    })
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
  async transfer({ folder, to, items, copy }: { folder: CloudflareFolder; to: CloudflareFolder; items: Array<{ uid: number; item: Listed; flags: string[] }>; copy: boolean }) {
    await this.open()
    return this.ctx.storage.transactionSync(() => {
      const sources = new Map(this.rowsByUid({ folder, uids: items.map((entry) => entry.uid) }).map((row) => [row.uid, row]))
      const pairs = this.change(to, (change) =>
        items.map(({ uid, item, flags: located }): [number, number] => {
          const source = sources.get(uid)
          const flags = (source ? decodeFlags(source.flags) : located).filter((flag) => flag !== FLAG_DELETED)
          return [uid, this.upsert({ folder: to, change, item, flags })]
        }),
      )
      if (!copy) this.change(folder, (change) => items.forEach(({ uid }) => change.remove(uid)))
      return { uidValidity: this.folderRow(to).uidValidity, pairs }
    })
  }

  /**
   * Claims a Message-ID for one submit. Null: the claim is ours. Else the state an earlier submit of the
   * same mail left, and this one must not send. A claim is never taken twice, so one mail is sent once.
   */
  async claimSend({ messageId }: { messageId: string }): Promise<SubmissionState | null> {
    await this.open()
    const now = Date.now()
    this.sql.exec('DELETE FROM Submission WHERE at < ?', now - SUBMISSION_TTL_MS)
    const earlier = this.sql.exec<{ state: SubmissionState }>('SELECT state FROM Submission WHERE messageId = ?', messageId).toArray()[0]
    if (earlier) return earlier.state
    this.sql.exec('INSERT INTO Submission (messageId, state, at) VALUES (?, ?, ?)', messageId, 'sending', now)
    return null
  }

  /**
   * Ends a claim. refused: Cloudflare took nothing, so the same mail may be submitted again.
   * uncertain stays claimed: a retry could send a mail twice that was in fact delivered.
   */
  async settleSend({ messageId, outcome }: { messageId: string; outcome: 'sent' | 'uncertain' | 'refused' }): Promise<void> {
    await this.open()
    if (outcome === 'refused') this.sql.exec('DELETE FROM Submission WHERE messageId = ?', messageId)
    else this.sql.exec('UPDATE Submission SET state = ? WHERE messageId = ?', outcome, messageId)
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
  private async refresh({ scope, folder }: { scope: Scope; folder: CloudflareFolder }) {
    const before = this.folderRow(folder)
    const firstSync = before.syncedAt === 0
    const full = firstSync || Date.now() - before.syncedAt > FULL_SYNC_INTERVAL_MS
    const listedAt = before.highestModseq
    const listed = await this.listKeys({ scope, folder, top: !full })

    this.ctx.storage.transactionSync(() => {
      const known = full
        ? this.sql.exec<{ uid: number; stamp: string; modseq: number }>('SELECT uid, stamp, modseq FROM Message WHERE folder = ?', folder).toArray()
        : chunks(listed.map((item) => item.stamp), SQL_PARAM_CHUNK).flatMap((chunk) =>
            this.sql.exec<{ uid: number; stamp: string; modseq: number }>(`SELECT uid, stamp, modseq FROM Message WHERE folder = ? AND stamp IN (${chunk.map(() => '?').join(',')})`, folder, ...chunk).toArray(),
          )
      const expungedSince = new Set(
        this.sql.exec<{ stamp: string }>('SELECT stamp FROM Expunged INDEXED BY ExpungedModseq WHERE folder = ? AND modseq > ?', folder, listedAt).toArray().map((row) => row.stamp),
      )
      const plan = planSync({ listed, known, expungedSince, listedAt, full })
      const flags = discoveredFlags({ folder, firstSync })
      this.change(folder, (change) => {
        for (const item of plan.add) change.insert(item, flags)
        for (const uid of plan.remove) change.remove(uid)
      })
      if (full) this.sql.exec('UPDATE Folder SET syncedAt = ? WHERE name = ?', Date.now(), folder)
    })
  }
}

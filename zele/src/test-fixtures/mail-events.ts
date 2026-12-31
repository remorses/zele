// End to end check of mail events against a loopback zele.sh API: the shared read path
// (readMailEvents), the `mail watch` command, and the MCP event mail.received over the real
// serveStdio entry. Run only in a child with a disposable HOME (see mail-events.test.ts).

import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { EventsClientExtension } from '@modelcontextprotocol/client/ext/events'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { goke } from 'goke'
import { closeDb, getDb, schema } from '../db.ts'
import { loadWatchSources, readMailEventBatch, readMailEvents, type MailEventPage } from '../mail-events.ts'
import { createMailEvents, createMcpServerFactory } from '../mcp-server.ts'

assert.ok(process.env.HOME?.includes('zele-events-test-'))
const INBOXES = ['alice@zele.sh', 'bob@zele.sh']
const CLI_PATH = path.resolve(import.meta.dirname, '../cli.ts')

await using cleanup = new AsyncDisposableStack()
cleanup.defer(closeDb)

// ── Loopback zele.sh API ──
type Stored = { messageId: string; inbox: string; subject: string; from: string }
const messages: Stored[] = []
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
let counter = 0
/** A ULID like zele.sh makes them: time, then a counter instead of random bits, so IDs made later sort later. */
function ulid() {
  const digits = (value: number, length: number) => Array.from({ length }, (_, i) => CROCKFORD[Math.floor(value / 32 ** (length - 1 - i)) % 32]).join('')
  return digits(Date.now(), 10) + digits(counter++, 16)
}
/** Failing inboxes answer 503, like a server or network error. */
const failing = new Set<string>()
function deliver({ inbox, subject, from = 'stranger@example.com', messageId = ulid() }: { inbox: string; subject: string; from?: string; messageId?: string }) {
  messages.push({ messageId, inbox, subject, from })
}
function meta(m: Stored) {
  return {
    messageId: m.messageId, inbox: m.inbox, receivedAt: new Date().toISOString(), fromEmail: m.from, fromName: '',
    to: [{ name: '', email: m.inbox }], cc: [], subject: m.subject, snippet: `Body of ${m.subject}`,
    messageIdHeader: `<${m.messageId}@example.com>`, inReplyTo: '', size: 100, hasAttachments: false, folder: 'inbox', unread: true, starred: false,
  }
}
const server = http.createServer((request, response) => {
  const url = new URL(request.url!, 'http://localhost')
  if (request.headers.authorization !== 'Bearer test-token') {
    response.writeHead(401)
    response.end('{}')
    return
  }
  if (url.pathname === '/api/v1/messages') {
    const inbox = url.searchParams.get('inbox')
    if (failing.has(inbox!)) {
      response.writeHead(503)
      response.end('{"message":"unavailable"}')
      return
    }
    const limit = Number(url.searchParams.get('limit'))
    const offset = Number(url.searchParams.get('cursor') ?? 0)
    const q = url.searchParams.get('q')?.toLowerCase()
    const all = messages.filter((m) => m.inbox === inbox && (!q || m.subject.toLowerCase().includes(q))).sort((a, b) => (a.messageId < b.messageId ? 1 : -1))
    const page = all.slice(offset, offset + limit)
    response.end(JSON.stringify({ messages: page.map(meta), nextCursor: offset + limit < all.length ? String(offset + limit) : null }))
    return
  }
  const [, id, raw] = url.pathname.match(/^\/api\/v1\/messages\/([^/]+)(\/raw)?$/) ?? []
  const found = messages.find((m) => m.messageId === id)
  if (!found) {
    response.writeHead(404)
    response.end('{"message":"not found"}')
    return
  }
  response.end(raw ? `From: ${found.from}\r\nTo: ${found.inbox}\r\nSubject: ${found.subject}\r\n\r\nBody of ${found.subject}` : JSON.stringify(meta(found)))
})
cleanup.defer(() => new Promise<void>((resolve) => {
  server.close(() => resolve())
  server.closeAllConnections()
}))
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const address = server.address()
assert.ok(address && typeof address !== 'string')
const apiUrl = `http://127.0.0.1:${address.port}`

const db = getDb()
const now = new Date()
for (const email of INBOXES) {
  db.insert(schema.account).values({
    email, appId: 'zele_sh', accountType: 'zele_sh', accountStatus: 'active', capabilities: 'mail',
    tokens: JSON.stringify({ apiUrl }), createdAt: now, updatedAt: now,
  }).run()
}
db.insert(schema.zeleShSession).values({ apiUrl, ownerEmail: 'owner@gmail.com', token: 'test-token', createdAt: now }).run()

const subjects = (page: MailEventPage | Error) => {
  assert.ok(!(page instanceof Error), page instanceof Error ? page.message : '')
  return page.events.map((e) => `${e.data.account}: ${e.data.subject}`)
}

console.log('Unknown account is an error that names it, also with valid ones')
const unknown = await loadWatchSources({ accounts: ['alice@zele.sh', 'nobody@example.com'], folders: ['inbox'] })
assert.ok(unknown instanceof Error)
assert.match(unknown.message, /"nobody@example\.com"/)

const sources = await loadWatchSources({ accounts: INBOXES, folders: ['inbox'] })
assert.ok(!(sources instanceof Error))
deliver({ inbox: 'alice@zele.sh', subject: 'Before start' })
const start = await readMailEvents({ sources, after: null })
assert.ok(!(start instanceof Error))
assert.deepEqual(start.events, [])

console.log('Two emails at the same time, in two accounts, arrive between two reads')
deliver({ inbox: 'alice@zele.sh', subject: 'First' })
deliver({ inbox: 'bob@zele.sh', subject: 'Second' })
const first = await readMailEvents({ sources, after: start.cursor })
assert.deepEqual(subjects(first), ['alice@zele.sh: First', 'bob@zele.sh: Second'])
assert.ok(!(first instanceof Error))
assert.equal(first.events[0]!.data.read, `zele mail read ${first.events[0]!.data.thread_id} --account alice@zele.sh`)

console.log('Replaying an old cursor (killed run, dropped connection) returns the same events; the new cursor none')
const replay = await readMailEvents({ sources, after: start.cursor })
assert.ok(!(replay instanceof Error))
assert.deepEqual(replay.events.map((e) => e.id), first.events.map((e) => e.id))
assert.deepEqual(subjects(await readMailEvents({ sources, after: first.cursor })), [])

console.log('A limit splits a long backlog without losing mail')
for (const n of [1, 2, 3]) deliver({ inbox: 'alice@zele.sh', subject: `Backlog ${n}` })
const part = await readMailEvents({ sources, after: first.cursor, limit: 2 })
assert.ok(!(part instanceof Error))
assert.equal(part.hasMore, true)
assert.deepEqual(subjects(part), ['alice@zele.sh: Backlog 1'])
const rest = await readMailEvents({ sources, after: part.cursor })
assert.deepEqual(subjects(rest), ['alice@zele.sh: Backlog 2', 'alice@zele.sh: Backlog 3'])
assert.ok(!(rest instanceof Error))

console.log('The limit counts events of every source together')
deliver({ inbox: 'alice@zele.sh', subject: 'Shared 1' })
deliver({ inbox: 'bob@zele.sh', subject: 'Shared 2' })
const one = await readMailEvents({ sources, after: rest.cursor, limit: 1 })
assert.ok(!(one instanceof Error))
assert.equal(one.hasMore, true)
assert.deepEqual(subjects(one), ['alice@zele.sh: Shared 1'])
const two = await readMailEvents({ sources, after: one.cursor, limit: 1 })
assert.deepEqual(subjects(two), ['bob@zele.sh: Shared 2'])
assert.ok(!(two instanceof Error))

console.log('An older ID stored after a newer one (slow upload) is still delivered')
const lateId = ulid()
deliver({ inbox: 'alice@zele.sh', subject: 'Fast' })
const fast = await readMailEvents({ sources, after: two.cursor })
assert.deepEqual(subjects(fast), ['alice@zele.sh: Fast'])
assert.ok(!(fast instanceof Error))
deliver({ inbox: 'alice@zele.sh', subject: 'Slow', messageId: lateId })
const slow = await readMailEvents({ sources, after: fast.cursor })
assert.deepEqual(subjects(slow), ['alice@zele.sh: Slow'])
assert.ok(!(slow instanceof Error))
assert.deepEqual(subjects(await readMailEvents({ sources, after: slow.cursor })), [])

console.log('Mail a moment apart comes out in one batch')
deliver({ inbox: 'bob@zele.sh', subject: 'Burst 1' })
setTimeout(() => deliver({ inbox: 'alice@zele.sh', subject: 'Burst 2' }), 50)
const batch = await readMailEventBatch({ sources, after: slow.cursor, groupMs: 300 })
assert.deepEqual(subjects(batch), ['bob@zele.sh: Burst 1', 'alice@zele.sh: Burst 2'])
assert.ok(!(batch instanceof Error))

console.log('The filter skips mail, and the next read with the same filter does not repeat it')
deliver({ inbox: 'alice@zele.sh', subject: 'Newsletter' })
deliver({ inbox: 'alice@zele.sh', subject: 'Invoice 7' })
const filtered = await readMailEvents({ sources, filter: 'invoice', after: batch.cursor })
assert.deepEqual(subjects(filtered), ['alice@zele.sh: Invoice 7'])
assert.ok(!(filtered instanceof Error))
assert.deepEqual(subjects(await readMailEvents({ sources, filter: 'invoice', after: filtered.cursor })), [])
const unfiltered = await readMailEvents({ sources, after: batch.cursor })
assert.deepEqual(subjects(unfiltered), ['alice@zele.sh: Newsletter', 'alice@zele.sh: Invoice 7'])
assert.ok(!(unfiltered instanceof Error))
let cursor = unfiltered.cursor

console.log('A start read fails when a source is unreachable or the folder does not exist')
failing.add('bob@zele.sh')
const unreachable = await readMailEvents({ sources, after: null })
assert.ok(unreachable instanceof Error)
assert.match(unreachable.message, /^Cannot watch inbox of bob@zele\.sh/)
console.log('Later, an unreachable source keeps its position and catches up')
deliver({ inbox: 'bob@zele.sh', subject: 'During outage' })
const outage = await readMailEvents({ sources, after: cursor })
assert.ok(!(outage instanceof Error))
assert.deepEqual(outage.events, [])
assert.equal(outage.warnings.length, 1)
failing.delete('bob@zele.sh')
const recovered = await readMailEvents({ sources, after: outage.cursor })
assert.deepEqual(subjects(recovered), ['bob@zele.sh: During outage'])
assert.ok(!(recovered instanceof Error))
cursor = recovered.cursor
const typo = await loadWatchSources({ accounts: ['alice@zele.sh'], folders: ['inobx'] })
assert.ok(!(typo instanceof Error))
const typoRead = await readMailEvents({ sources: typo, after: null })
assert.ok(typoRead instanceof Error)
assert.match(typoRead.message, /zele\.sh folders are/)

console.log('mail watch: a timeout prints the cursor and the exact next command')
const run = (args: string[]) =>
  promisify(execFile)('bun', [CLI_PATH, ...args], { env: process.env, signal: AbortSignal.timeout(20_000) })
    .then((r) => ({ code: 0, ...r }), (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }))
const unknownRun = await run(['mail', 'watch', '--account', 'alice@zele.sh', '--account', 'nobody@example.com', '--timeout', '1'])
assert.equal(unknownRun.code, 1)
assert.match(unknownRun.stderr, /No account matches "nobody@example\.com"/)
const quiet = await run(['mail', 'watch', '--account', 'alice@zele.sh', '--account', 'bob@zele.sh', '--interval', '1', '--timeout', '2', '--after', cursor])
assert.equal(quiet.code, 1)
assert.match(quiet.stderr, /resume with: zele mail watch --account alice@zele.sh --account bob@zele.sh --interval 1 --timeout 2 --after \S+/)
assert.match(quiet.stdout, /^summary: 0 new emails after \d+s\nitems: \[\]\ncursor: \S+\nnext: zele mail watch --account alice@zele.sh --account bob@zele.sh --interval 1 --timeout 2 --after \S+\n$/)
const badCursor = await run(['mail', 'watch', '--after', 'not-a-cursor'])
assert.equal(badCursor.code, 1)
assert.match(badCursor.stderr, /is not a mail watch cursor/)

console.log('MCP event mail.received over serveStdio')
const events = createMailEvents({ pollMs: 50, groupMs: 50 })
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
const handle = serveStdio(createMcpServerFactory({ cli: goke('zele'), version: '0.0.0', commandFilter: () => true, events }), { transport: serverTransport })
cleanup.defer(() => handle.close())
const clientEvents = new EventsClientExtension({ pollIntervalFloorMs: 10 })
const client = new Client({ name: 'test', version: '0.0.0' }, { versionNegotiation: { mode: 'auto' }, extensions: [clientEvents] })
await client.connect(clientTransport)
cleanup.defer(() => client.close())

const refused = await clientEvents.subscribe({ name: 'mail.received', arguments: { account: ['bob@zele.sh', 'nobody@example.com'] } }).then(() => null, (e: Error & { kind?: string }) => e)
assert.equal(refused?.kind, 'invalidParams')
assert.match(refused.message, /"nobody@example\.com"/)

const subscription = await clientEvents.subscribe({ name: 'mail.received', arguments: { account: INBOXES, filter: 'mcp' } })
deliver({ inbox: 'bob@zele.sh', subject: 'MCP hello' })
deliver({ inbox: 'bob@zele.sh', subject: 'Not matching' })
const received: unknown[] = []
for await (const event of subscription) {
  received.push(event.data)
  break
}
assert.deepEqual(received.map((d) => {
  const { thread_id, message_id, date, read, ...rest } = d as Record<string, string>
  assert.equal(read, `zele mail read ${thread_id} --account bob@zele.sh`)
  return rest
}), [{ account: 'bob@zele.sh', folder: 'inbox', from: 'stranger@example.com', to: ['bob@zele.sh'], subject: 'MCP hello', snippet: 'Body of MCP hello' }])

console.log('A logged out account ends the read with an error that names it')
db.delete(schema.zeleShSession).run()
const loggedOut = await readMailEvents({ sources, after: cursor })
assert.ok(loggedOut instanceof Error)
assert.match(loggedOut.message, /^Cannot watch inbox of alice@zele\.sh: Not signed in/)

console.log('Mail events verified')

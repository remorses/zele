// One flow through the real Worker in workerd: auth, index build, new mail, flags, body, move, copy,
// expunge, append, submit, and a change made behind the index (what the zele CLI does through R2).

import { runInDurableObject } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { expect, test } from 'vitest'
import { appPasswordKey, encodeMailbox, generateAppPassword, hashAppSecret, messageKey, newStamp, parseObjectKey, seenBody, seenPrefix } from '../../zele/src/mail-keys.ts'
import { receiveEmail } from './mail.ts'

const address = 'hello@example.com'
const scope = { domain: 'example.com', mailbox: encodeMailbox(address)! }
const worker = exports.default

function rawMessage({ subject, id }: { subject: string; id: string }) {
  return `From: Ada <ada@example.org>\r\nTo: ${address}\r\nSubject: ${subject}\r\nMessage-ID: <${id}@example.org>\r\n\r\nBody of ${subject}\r\n`
}

async function deliver(subject: string) {
  const raw = rawMessage({ subject, id: crypto.randomUUID() })
  await receiveEmail(
    { from: 'bounce@example.org', to: address, headers: new Headers({ from: 'Ada <ada@example.org>', to: address, subject }), raw: new Response(raw).body!, setReject: () => {}, forward: async () => {} },
    env,
  )
}

test('gateway API flow', async () => {
  const generated = generateAppPassword()
  await env.MAIL.put(appPasswordKey({ ...scope, id: generated.id }), JSON.stringify({ v: 1, hash: await hashAppSecret(generated.secret), name: 'test', createdAt: new Date().toISOString() }))
  const basic = (password: string) => ({ authorization: 'Basic ' + btoa(`${address}:${password}`) })
  const call = (path: string, init: RequestInit = {}) => worker.fetch(new Request('https://zele-mail.example.com' + path, { ...init, headers: { ...basic(generated.password), ...init.headers } }))
  const rpc = async (body: Record<string, unknown>) => {
    const response = await call('/rpc', { method: 'POST', body: JSON.stringify(body) })
    return { status: response.status, data: (await response.json()) as any }
  }
  /** The frames of a /bodies answer: uid to bytes, or null for a uid that does not exist. */
  const bodies = async (body: Record<string, unknown>) => {
    const response = await call('/bodies', { method: 'POST', body: JSON.stringify(body) })
    const bytes = new Uint8Array(await response.arrayBuffer())
    const view = new DataView(bytes.buffer)
    const frames: Array<[number, string | null]> = []
    for (let offset = 0; offset < bytes.length; ) {
      const uid = view.getUint32(offset)
      const length = view.getUint32(offset + 4)
      offset += 8
      if (length === 0xffffffff) frames.push([uid, null])
      else frames.push([uid, new TextDecoder().decode(bytes.subarray(offset, (offset += length)))])
    }
    return frames
  }
  /** R2 keys of a folder, newest message first. */
  const keys = async (folder: string) => (await env.MAIL.list({ prefix: `${scope.domain}/${scope.mailbox}/${folder}/` })).objects.map((object) => object.key)

  await deliver('one')
  await deliver('two')

  // Auth: wrong secret, wrong format, and the password with different case and spacing.
  const wrong = generated.password.slice(0, -1) + (generated.password.endsWith('a') ? 'b' : 'a')
  expect((await worker.fetch(new Request('https://x/rpc', { method: 'POST', headers: basic(wrong), body: '{"op":"folders"}' }))).status).toBe(401)
  expect((await worker.fetch(new Request('https://x/rpc', { method: 'POST', headers: basic('short'), body: '{"op":"folders"}' }))).status).toBe(401)
  const spaced = await worker.fetch(new Request('https://x/rpc', { method: 'POST', headers: basic(generated.password.toUpperCase().replaceAll('-', ' ')), body: '{"op":"folders"}' }))
  expect(spaced.status).toBe(200)
  expect(spaced.headers.get('x-zele-worker')).toBe('10')

  // New deliveries stay unread even before the first IMAP sync.
  const first = await rpc({ op: 'folders' })
  const inbox = first.data.folders.find((folder: any) => folder.name === 'inbox')
  expect(first.data.address).toBe(address)
  expect(first.data.folders.map((folder: any) => folder.name)).toEqual(['inbox', 'sent', 'drafts', 'archive', 'trash'])
  expect({ total: inbox.total, unseen: inbox.unseen, uidNext: inbox.uidNext }).toEqual({ total: 2, unseen: 2, uidNext: 3 })

  const all = await rpc({ op: 'snapshot', folder: 'inbox', since: 0 })
  expect(all.data.changed.map((entry: any) => [entry.uid, entry.flags])).toEqual([[1, []], [2, []]])
  expect(all.data.gone).toEqual([])

  await rpc({ op: 'flags', folder: 'inbox', uids: [1, 2], mode: 'add', flags: ['\\Seen'] })
  const baseline = await rpc({ op: 'snapshot', folder: 'inbox', since: 0 })

  // New mail shows up in the next poll as a delta, unread.
  await deliver('three')
  const delta = await rpc({ op: 'snapshot', folder: 'inbox', since: baseline.data.folder.highestModseq })
  expect(delta.data.changed.map((entry: any) => [entry.uid, entry.flags])).toEqual([[3, []]])
  expect(delta.data.folder.unseen).toBe(1)

  const flagged = await rpc({ op: 'flags', folder: 'inbox', uids: [3], mode: 'add', flags: ['\\seen', '\\Flagged', '\\Recent'] })
  expect(flagged.data.folder.unseen).toBe(0)
  const afterFlags = await rpc({ op: 'snapshot', folder: 'inbox', since: delta.data.folder.highestModseq })
  expect(afterFlags.data.changed.map((entry: any) => [entry.uid, entry.flags])).toEqual([[3, ['\\Flagged', '\\Seen']]])

  // A CLI mark changes the next delta, preserves keywords, and does not change the UID.
  const marker = (key: string) => seenPrefix(scope) + parseObjectKey(key)!.stamp
  const third = marker((await keys('inbox'))[0]!)
  expect(await (await env.MAIL.get(third))?.text()).toBe('read')
  await env.MAIL.put(third, seenBody(true))
  const unread = await rpc({ op: 'snapshot', folder: 'inbox', since: afterFlags.data.folder.highestModseq })
  expect(unread.data.folder.unseen).toBe(1)
  expect(unread.data.changed.map((entry: any) => [entry.uid, entry.flags])).toEqual([[3, ['\\Flagged']]])
  await env.MAIL.put(third, seenBody(false))
  await rpc({ op: 'flags', folder: 'inbox', uids: [3], mode: 'add', flags: ['$test'] })
  const read = await rpc({ op: 'snapshot', folder: 'inbox', since: unread.data.folder.highestModseq })
  expect(read.data.folder.unseen).toBe(0)
  expect(read.data.changed[0].flags).toEqual(['$test', '\\Flagged', '\\Seen'])

  // Bodies: several messages in one call, in request order, whole or only the head; a missing uid is marked.
  const three = afterFlags.data.changed[0]
  const whole = await bodies({ folder: 'inbox', uids: [3, 99, 1] })
  expect(whole.map(([uid, text]) => [uid, text?.match(/Subject: \w+/)?.[0] ?? null])).toEqual([[3, 'Subject: three'], [99, null], [1, 'Subject: one']])
  expect(new TextEncoder().encode(whole[0]![1]!).length).toBe(three.size)
  expect(await bodies({ folder: 'inbox', uids: [3], head: 10 })).toEqual([[3, 'From: Ada ']])
  expect((await call('/bodies', { method: 'POST', body: JSON.stringify({ folder: 'inbox', uids: [] }) })).status).toBe(400)
  expect((await call('/bodies', { method: 'POST', body: JSON.stringify({ folder: 'nope', uids: [1] }) })).status).toBe(404)
  expect(JSON.stringify(all.data.changed)).not.toContain('example.com/')

  // Move keeps the stamp (the CLI message ID) and gives a new UID in the destination.
  const [keyThree, keyTwo, keyOne] = await keys('inbox')
  const moved = await rpc({ op: 'move', folder: 'inbox', to: 'archive', uids: [1] })
  expect(moved.data.pairs).toEqual([[1, 1]])
  expect((await rpc({ op: 'snapshot', folder: 'archive', since: 0 })).data.changed.map((entry: any) => entry.uid)).toEqual([1])
  expect((await keys('archive')).map((key) => parseObjectKey(key)!.stamp)).toEqual([parseObjectKey(keyOne!)!.stamp])
  expect(await env.MAIL.head(keyOne!)).toBe(null)
  const afterMove = await rpc({ op: 'snapshot', folder: 'inbox', since: afterFlags.data.folder.highestModseq })
  expect(afterMove.data.gone).toEqual([1])

  // Copy into the same folder: a second message with its own stamp and UID.
  await env.MAIL.put(marker(keyTwo!), seenBody(true))
  const copied = await rpc({ op: 'move', folder: 'inbox', to: 'inbox', uids: [2], copy: true })
  expect(copied.data.pairs).toEqual([[2, 4]])
  const copyKey = (await keys('inbox')).find((key) => key !== keyTwo && key !== keyThree)!
  expect(await (await env.MAIL.get(marker(copyKey)))?.text()).toBe('unread')
  expect((await rpc({ op: 'move', folder: 'inbox', to: 'inbox', uids: [2] })).status).toBe(400)

  // Expunge deletes only what is flagged \Deleted, in R2 too.
  await rpc({ op: 'flags', folder: 'inbox', uids: [2], mode: 'add', flags: ['\\Deleted'] })
  expect((await rpc({ op: 'expunge', folder: 'inbox' })).data.gone).toEqual([2])
  expect(await env.MAIL.head(keyTwo!)).toBe(null)
  expect(await env.MAIL.head(marker(keyTwo!))).toBe(null)
  expect(await (await env.MAIL.get(marker(copyKey)))?.text()).toBe('unread')
  expect((await rpc({ op: 'folders', folder: 'inbox' })).data.folders.map((folder: any) => [folder.name, folder.total])).toEqual([['inbox', 2]])

  // Append a draft.
  const draft = await call('/append/drafts?flags=' + encodeURIComponent('\\Draft,\\Seen'), { method: 'PUT', body: rawMessage({ subject: 'draft', id: 'draft' }) })
  expect(await draft.json()).toMatchObject({ uid: 1 })
  const drafts = await rpc({ op: 'snapshot', folder: 'drafts', since: 0 })
  expect(drafts.data.changed.map((entry: any) => entry.flags)).toEqual([['\\Draft', '\\Seen']])
  expect((await call('/append/nope', { method: 'PUT', body: 'x' })).status).toBe(404)

  // Submit: only as the mailbox address, and one Message-ID is sent once.
  const outgoing = `From: ${address}\r\nTo: a@example.org\r\nSubject: out\r\nMessage-ID: <out-1@example.com>\r\nUser-Agent: test\r\n\r\nhi\r\n`
  expect((await call('/submit?from=other@example.com&to=a@example.org', { method: 'POST', body: outgoing })).status).toBe(403)
  const spoofed = outgoing.replace(`From: ${address}`, `From: "${address}" <boss@example.com>`)
  expect((await call(`/submit?from=${address}&to=a@example.org`, { method: 'POST', body: spoofed })).status).toBe(403)
  const sent = await call(`/submit?from=${address}&to=a@example.org&to=b@example.org`, { method: 'POST', body: outgoing })
  expect({ status: sent.status, data: await sent.json() }).toMatchObject({ status: 200, data: { accepted: ['a@example.org', 'b@example.org'], rejected: [] } })
  expect((await call(`/submit?from=${address}&to=a@example.org`, { method: 'POST', body: outgoing })).status).toBe(409)
  // The same message to one more recipient (a mail app splits long recipient lists): only the new one is sent.
  const more = await call(`/submit?from=${address}&to=a@example.org&to=c@example.org`, { method: 'POST', body: outgoing })
  expect({ status: more.status, data: await more.json() }).toMatchObject({ status: 200, data: { accepted: ['a@example.org', 'c@example.org'], rejected: [] } })
  expect((await call(`/submit?from=${address}&to=c@example.org`, { method: 'POST', body: outgoing })).status).toBe(409)
  expect((await call(`/submit?from=${address}&to=a@example.org`, { method: 'POST', body: outgoing.replace('Subject: out', 'Subject: out\rFrom: x@example.org') })).status).toBe(400)

  // A change behind the index (the CLI deleting through R2) is found by the next full sync.
  const stub = env.MAILBOX.get(env.MAILBOX.idFromName(`${scope.domain}/${scope.mailbox}`))
  // A stale UID must not erase the CLI move's read marker, even before archive discovery.
  await env.MAIL.put(keyThree!.replace('/inbox/', '/archive/'), 'moved')
  await env.MAIL.delete(keyThree!)
  await rpc({ op: 'flags', folder: 'inbox', uids: [3], mode: 'add', flags: ['\\Deleted'] })
  expect((await rpc({ op: 'expunge', folder: 'inbox' })).data.gone).toEqual([3])
  expect(await (await env.MAIL.get(third))?.text()).toBe('read')
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec('UPDATE Folder SET syncedAt = 1')
  })
  const synced = await rpc({ op: 'snapshot', folder: 'inbox', since: 0 })
  expect(synced.data.folder.total).toBe(1)
  expect(synced.data.changed.map((entry: any) => entry.uid)).toEqual([4])
})

test('upgrade exports existing unseen rows without replacing newer CLI marks', async () => {
  const scope = { domain: 'example.com', mailbox: 'legacy' }
  const stub = env.MAILBOX.get(env.MAILBOX.idFromName('example.com/legacy'))
  const stamps = Array.from({ length: 52 }, (_, i) => newStamp(Date.now() - i * 1000))
  for (const [i, stamp] of stamps.entries()) {
    const key = messageKey({ ...scope, stamp, folder: 'inbox', get: () => '', envelope: {} })
    await env.MAIL.put(key, 'body')
    await stub.add({ folder: 'inbox', item: { key, stamp, size: 4 }, flags: i === 2 ? ['\\Seen'] : ['$kept'] })
  }
  const prefix = seenPrefix(scope)
  await env.MAIL.put(prefix + stamps[1], seenBody(false))
  const first = await stub.snapshot({ scope, folder: 'inbox', since: 0 })
  expect(first.folder.unseen).toBe(50)
  expect(first.changed.slice(0, 3).map((row) => row.flags)).toEqual([['$kept'], ['$kept', '\\Seen'], ['\\Seen']])
  expect(await (await env.MAIL.get(prefix + stamps[0]))?.text()).toBe('unread')
  expect(await env.MAIL.head(prefix + stamps[2])).toBeNull()
  // UID 52 is older than the top-50 poll. Import it on the next batch, then mark it read in R2.
  const oldest = prefix + stamps[51]
  expect(await env.MAIL.head(oldest)).toBeNull()
  await stub.folders({ scope, folder: 'inbox' })
  expect(await (await env.MAIL.get(oldest))?.text()).toBe('unread')
  await env.MAIL.put(oldest, seenBody(false))
  const delta = await stub.snapshot({ scope, folder: 'inbox', since: first.folder.highestModseq })
  expect(delta.changed.map((entry) => entry.uid)).toEqual([52])
  expect(delta.folder.unseen).toBe(49)
  await runInDurableObject(stub, (instance) => instance.alarm())
  const rebuilt = await stub.snapshot({ scope, folder: 'inbox', since: 0 })
  expect(rebuilt.folder.unseen).toBe(49)
})

test('polls rotate through older marks and moves keep STORE changes made after locate', async () => {
  const scope = { domain: 'example.com', mailbox: 'rotation' }
  const stub = env.MAILBOX.get(env.MAILBOX.idFromName('example.com/rotation'))
  const now = Date.now()
  const stamp = newStamp(now)
  const key = messageKey({ ...scope, stamp, folder: 'inbox', get: () => '', envelope: { unread: true } })
  await env.MAIL.put(key, 'body')
  const baseline = await stub.snapshot({ scope, folder: 'inbox', since: 0 })
  expect(baseline.folder.unseen).toBe(1)
  const prefix = seenPrefix(scope)
  for (let i = 0; i < 250; i += 50) {
    await Promise.all(Array.from({ length: 50 }, (_, j) => env.MAIL.put(prefix + newStamp(now + i + j + 1), 'read')))
  }
  await env.MAIL.put(prefix + stamp, 'read')
  const poll = () => stub.snapshot({ scope, folder: 'inbox', since: baseline.folder.highestModseq })
  expect((await poll()).folder.unseen).toBe(1)
  expect((await poll()).folder.unseen).toBe(0)
  const [located] = await stub.locate({ folder: 'inbox', uids: [1] })
  await Promise.all([
    poll(),
    stub.flags({ scope, folder: 'inbox', uids: [1], mode: 'remove', flags: ['\\Seen'] }),
  ])
  const target = key.replace('/inbox/', '/archive/')
  await env.MAIL.put(target, 'body')
  await env.MAIL.delete(key)
  await stub.transfer({ scope, folder: 'inbox', to: 'archive', copy: false, items: [
    { uid: 1, item: { key: target, stamp, size: 4 }, flags: located!.flags },
  ] })
  const [moved] = await stub.locate({ folder: 'archive', uids: [1] })
  expect(moved!.flags).not.toContain('\\Seen')
})

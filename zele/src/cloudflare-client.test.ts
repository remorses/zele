// CloudflareMailClient against an in-memory R2 bucket that follows the REST list contract
// (prefix, delimiter, start_after, cursor, per_page, is_truncated). Inbound mail goes through the Worker's real email handler.

import type Cloudflare from 'cloudflare'
import { afterEach, expect, test, vi } from 'vitest'
import { receiveEmail } from '../../domain-worker/src/mail.ts'
import { BUCKET_NAME, WORKER_VERSION, messageKey, newStamp } from './cloudflare-api.js'
import { CloudflareMailClient } from './cloudflare-client.js'

const DOMAIN = 'example.com'
const MINUTE_MS = 60_000
const START_MS = Date.parse('2026-11-01T00:00:00Z')

afterEach(() => {
  vi.useRealTimers()
})

type ListParams = { prefix?: string; delimiter?: string; per_page?: number; cursor?: string; start_after?: string }

function createFakeR2() {
  const objects = new Map<string, { body: Uint8Array; customMetadata?: Record<string, string> }>()
  const sends: Array<{ from: string; recipients: string[]; mime: string }> = []
  const lists: ListParams[] = []
  const hooks: { onList?: (params: ListParams) => void } = {}

  const list = async (bucket: string, params: ListParams) => {
    expect(bucket).toBe(BUCKET_NAME)
    lists.push(params)
    hooks.onList?.(params)
    const prefix = params.prefix ?? ''
    const perPage = params.per_page ?? 20
    expect(perPage).toBeLessThanOrEqual(1000)
    const keys = [...objects.keys()].sort().filter((k) => k.startsWith(prefix))
    if (params.delimiter) {
      const delimited = [...new Set(keys.filter((k) => k.slice(prefix.length).includes(params.delimiter!)).map((k) => k.slice(0, k.indexOf(params.delimiter!, prefix.length) + 1)))]
      return { result: keys.filter((k) => !k.slice(prefix.length).includes(params.delimiter!)).map((key) => ({ key })), result_info: { delimited } }
    }
    const after = params.cursor ? Buffer.from(params.cursor, 'base64url').toString() : params.start_after
    const remaining = keys.filter((k) => after === undefined || k > after)
    const page = remaining.slice(0, perPage)
    const truncated = remaining.length > perPage
    return {
      result: page.map((key) => ({ key, size: objects.get(key)!.body.length, custom_metadata: objects.get(key)!.customMetadata })),
      result_info: { cursor: truncated ? Buffer.from(page.at(-1)!).toString('base64url') : '', is_truncated: truncated, per_page: perPage },
    }
  }
  const cf = {
    r2: {
      buckets: {
        objects: {
          list,
          get: async (key: string) => {
            const object = objects.get(key)
            if (!object) throw Object.assign(new Error('not found'), { status: 404 })
            return new Response(object.body)
          },
          upload: async (key: string, body: ArrayBuffer | Uint8Array) => {
            expect(new TextEncoder().encode(key).length).toBeLessThanOrEqual(1024)
            objects.set(key, { body: new Uint8Array(body) })
            return { key }
          },
          delete: async (key: string) => {
            objects.delete(key)
            return { key }
          },
        },
      },
    },
    emailSending: {
      sendRaw: async ({ from, recipients, mime_message }: { from: string; recipients: string[]; mime_message: string }) => {
        sends.push({ from, recipients, mime: mime_message })
        return { delivered: recipients, queued: [], permanent_bounces: [], suppressed_recipients: [] }
      },
    },
  }

  return {
    objects,
    sends,
    lists,
    /** Runs at the start of each list call, before the page is computed. */
    hooks,
    /** Keys without the domain and index: <mailbox>/<folder>. */
    places() {
      return [...objects.keys()].sort().map((k) => k.split('/').slice(1, 3).join('/'))
    },
    /** A client for the account hello@example.com, scoped to one address or (null) every mailbox. */
    client(mailbox: string | null = null) {
      return new CloudflareMailClient({
        account: { email: `hello@${DOMAIN}`, appId: 'cloudflare', accountType: 'cloudflare', capabilities: ['mail'] },
        mailbox,
        loadAccess: async () => ({ cf: cf as unknown as Cloudflare, accountId: 'account', domain: DOMAIN }),
      })
    },
  }
}

type FakeR2 = ReturnType<typeof createFakeR2>

/** Delivers one message through the real Worker at a fixed clock time. */
async function deliver(r2: FakeR2, { rcpt, mailFrom, headers, at }: { rcpt: string; mailFrom: string; headers: Record<string, string>; at: number }) {
  const raw = Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\nbody'
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(at)
  await receiveEmail(
    { from: mailFrom, to: rcpt, headers: new Headers(headers), raw: new Response(raw).body!, setReject: () => {}, forward: async () => {} },
    {
      ZELE_WORKER_VERSION: String(WORKER_VERSION),
      MAIL: {
        get: async () => null,
        put: async (key: string, body: ArrayBuffer, options: { customMetadata?: Record<string, string> }) => {
          r2.objects.set(key, { body: new Uint8Array(body), customMetadata: options.customMetadata })
        },
      },
    },
  )
  vi.useRealTimers()
}

/** Fast fixture for big mailboxes: writes the key the Worker would write, without the Worker. */
function storeInbound(r2: FakeR2, { subject, at, mailbox = 'hello', stamp = newStamp(at) }: { subject: string; at: number; mailbox?: string; stamp?: string }) {
  const headers: Record<string, string> = { from: 'news@shop.example', to: `${mailbox}@${DOMAIN}`, subject }
  const key = messageKey({ domain: DOMAIN, mailbox, folder: 'inbox', stamp, get: (name) => headers[name], envelope: { rt: `${mailbox}@${DOMAIN}`, mf: 'bounce@shop.example' } })
  r2.objects.set(key, { body: new TextEncoder().encode(`Subject: ${subject}\r\n\r\nbody`) })
}

async function listAll(client: CloudflareMailClient, { query, maxResults }: { query?: string; maxResults: number }) {
  const pages: string[][] = []
  let pageToken: string | undefined
  while (true) {
    const page = await client.listThreads({ query, maxResults, pageToken })
    if (page instanceof Error) throw page
    pages.push(page.threads.map((t) => t.subject))
    if (!page.nextPageToken) return pages
    pageToken = page.nextPageToken
  }
}

test('read state follows the mailbox and stamp across clients, pages and moves', async () => {
  const r2 = createFakeR2()
  const address = 'alice@example.com'
  const alice = r2.client(address)
  storeInbound(r2, { mailbox: 'alice', subject: 'legacy', at: START_MS })
  for (const i of [1, 2, 3]) {
    await deliver(r2, { rcpt: address, mailFrom: 'b@shop.org', headers: { Subject: 'Order ' + i }, at: START_MS + i })
  }
  expect(await listAll(alice, { query: 'is:read', maxResults: 1 })).toEqual([['legacy']])
  const list = await alice.listThreads({ query: 'IS:UNREAD subject:order' })
  if (list instanceof Error) throw list
  expect(list.threads.map((t) => t.subject)).toEqual(['Order 3', 'Order 2', 'Order 1'])
  const threadId = list.threads[0]!.id
  const other = r2.client()
  const before = [...r2.objects.entries()]
  expect(await other.getThread({ threadId })).toMatchObject({ parsed: { hasUnread: true, messages: [{ unread: true, labelIds: ['INBOX', 'UNREAD'] }] } })
  expect([...r2.objects.entries()]).toEqual(before)
  expect(await alice.markAsRead({ threadIds: [threadId, list.threads[2]!.id] })).toBeUndefined()
  expect(await listAll(other, { query: 'is:read', maxResults: 1 })).toEqual([['Order 3'], ['Order 1'], ['legacy']])
  expect(await other.archive({ threadIds: [threadId] })).toBeUndefined()
  expect(await alice.getMessage({ messageId: threadId })).toMatchObject({ unread: false, labelIds: [] })
  expect(await alice.markAsUnread({ threadIds: [threadId] })).toBeUndefined()
  expect(await other.trash({ threadId })).toBeUndefined()
  expect(await other.listThreads({ folder: 'trash', query: 'is:unread' })).toMatchObject({ threads: [{ subject: 'Order 3', unread: true }] })
  expect(await other.untrash({ threadId })).toBeUndefined()
  expect(await listAll(alice, { query: 'is:unread', maxResults: 1 })).toEqual([['Order 3'], ['Order 2'], []])
  expect(await r2.client('bob@example.com').markAsRead({ threadIds: [threadId] })).toBeInstanceOf(Error)
  expect(await alice.markAsRead({ threadIds: ['alice:inbox:' + newStamp()] })).toBeInstanceOf(Error)
})

test('flag pagination spans other folders without leaking marks across mailboxes', async () => {
  const r2 = createFakeR2()
  const at = START_MS
  const stamp = newStamp(at)
  storeInbound(r2, { subject: 'is:unread', at, stamp })
  storeInbound(r2, { subject: 'Other mailbox', mailbox: 'other', at, stamp })
  storeInbound(r2, { subject: 'Newer', at: at + 2000 })
  const client = r2.client()
  // An older inbox message can have thousands of marks from other folders ahead of it.
  for (let i = 1; i <= 1900; i++) {
    r2.objects.set(`${DOMAIN}/hello/.seen/${newStamp(at + i)}`, { body: Buffer.from('read') })
  }
  expect(await client.markAsUnread({ threadIds: ['hello:inbox:' + stamp] })).toBeUndefined()
  expect(await listAll(client, { query: 'is:unread', maxResults: 10 })).toEqual([['is:unread']])
  expect(await listAll(client, { query: 'is:read', maxResults: 10 })).toEqual([['Newer', 'Other mailbox']])
  r2.lists.length = 0
  expect(await listAll(client, { query: 'subject:missing', maxResults: 10 })).toEqual([[]])
  expect(r2.lists.filter((page) => page.prefix?.includes('/.seen/'))).toHaveLength(0)
  expect(await listAll(client, { query: 'is:read is:unread', maxResults: 10 })).toEqual([[]])
  expect(await client.markAsRead({ threadIds: ['hello:inbox:' + stamp] })).toBeUndefined()
  expect(await listAll(client, { query: '"is:unread"', maxResults: 10 })).toEqual([['is:unread']])
  expect(await listAll(client, { query: 'is:unread', maxResults: 10 })).toEqual([[]])
})

test('reply comes from the mailbox that received the mail, whatever the To header says', async () => {
  const r2 = createFakeR2()
  await deliver(r2, {
    rcpt: 'Support@example.com',
    mailFrom: 'bob@example.com',
    headers: { From: 'Bob <bob@example.com>', To: 'ceo@example.com', Subject: 'Printer', 'Message-ID': '<m1@example.com>' },
    at: START_MS,
  })
  const client = r2.client()
  const list = await client.listThreads()
  if (list instanceof Error) throw list
  expect(list.threads.map((t) => ({ id: t.id.replace(/\d.*/, ''), from: t.from.email, deliveredTo: t.deliveredTo }))).toMatchInlineSnapshot(`
    [
      {
        "deliveredTo": "support@example.com",
        "from": "bob@example.com",
        "id": "support:inbox:",
      },
    ]
  `)

  const sent = await client.sendInThread({ threadId: list.threads[0]!.id, body: 'On it' })
  if (sent instanceof Error) throw sent
  // Replying to our own Sent copy goes to its recipient, from the same mailbox.
  const reply = await client.sendInThread({ threadId: sent.message.threadId, body: 'Any news?' })
  if (reply instanceof Error) throw reply
  expect({ sends: r2.sends.map(({ from, recipients }) => `${from} -> ${recipients.join(', ')}`), places: r2.places() }).toMatchInlineSnapshot(`
    {
      "places": [
        "support/inbox",
        "support/sent",
        "support/sent",
      ],
      "sends": [
        "support@example.com -> bob@example.com",
        "support@example.com -> bob@example.com",
      ],
    }
  `)
})

test('a selected address reads only its own prefix; the domain reads every mailbox', async () => {
  const r2 = createFakeR2()
  for (const [i, rcpt] of ['alice@example.com', 'bob@example.com', 'alice@example.com', 'hello@example.com'].entries()) {
    await deliver(r2, { rcpt, mailFrom: 'x@acme.org', headers: { From: 'x@acme.org', Subject: `To ${rcpt} #${i}` }, at: START_MS + i * MINUTE_MS })
  }

  r2.lists.length = 0
  const prefixOf = (params: ListParams) => params.prefix?.replace(/\d{13}-[0-9a-f]{8}$/, '<stamp>')
  const alice = await r2.client('alice@example.com').listThreads()
  if (alice instanceof Error) throw alice
  expect({ subjects: alice.threads.map((t) => t.subject), prefixes: r2.lists.map((l) => l.prefix) }).toMatchInlineSnapshot(`
    {
      "prefixes": [
        "example.com/alice/inbox/",
        "example.com/alice/.seen/",
      ],
      "subjects": [
        "To alice@example.com #2",
        "To alice@example.com #0",
      ],
    }
  `)

  r2.lists.length = 0
  const all = await listAll(r2.client(), { maxResults: 3 })
  expect({ pages: all, calls: r2.lists.map((l) => `${prefixOf(l)}${l.delimiter ? ' (mailboxes)' : ''}`) }).toMatchInlineSnapshot(`
    {
      "calls": [
        "example.com/ (mailboxes)",
        "example.com/alice/inbox/",
        "example.com/bob/inbox/",
        "example.com/hello/inbox/",
        "example.com/alice/.seen/",
        "example.com/bob/.seen/<stamp>",
        "example.com/hello/.seen/<stamp>",
        "example.com/ (mailboxes)",
        "example.com/alice/inbox/",
        "example.com/bob/inbox/",
        "example.com/hello/inbox/",
        "example.com/alice/.seen/<stamp>",
      ],
      "pages": [
        [
          "To hello@example.com #3",
          "To alice@example.com #2",
          "To bob@example.com #1",
        ],
        [
          "To alice@example.com #0",
        ],
      ],
    }
  `)

  // deliveredto: narrows the domain listing to matching mailboxes before any message list.
  r2.lists.length = 0
  const bob = await r2.client().listThreads({ query: 'deliveredto:bob@' })
  if (bob instanceof Error) throw bob
  expect({ subjects: bob.threads.map((t) => t.subject), prefixes: r2.lists.map(prefixOf) }).toMatchInlineSnapshot(`
    {
      "prefixes": [
        "example.com/",
        "example.com/bob/inbox/",
        "example.com/bob/.seen/<stamp>",
      ],
      "subjects": [
        "To bob@example.com #1",
      ],
    }
  `)
})

test('new mail is sent and filed as the selected mailbox; --from only changes the From header', async () => {
  const r2 = createFakeR2()
  const alice = r2.client('alice@example.com')
  const plain = await alice.sendMessage({ to: [{ email: 'bob@other.org' }], subject: 'One', body: 'x' })
  const aliased = await alice.sendMessage({ to: [{ email: 'bob@other.org' }], subject: 'Two', body: 'x', fromEmail: 'sales@example.com' })
  const domainWide = await r2.client().sendMessage({ to: [{ email: 'bob@other.org' }], subject: 'Three', body: 'x' })
  const foreign = await alice.sendMessage({ to: [{ email: 'bob@other.org' }], subject: 'Four', body: 'x', fromEmail: 'me@other.org' })
  // A follow-up to the aliased Sent copy still goes to its recipient, as the mailbox.
  if (aliased instanceof Error) throw aliased
  expect(await alice.listThreads({ folder: 'sent', query: 'is:unread' })).toMatchObject({ threads: [] })
  const followUp = await alice.sendInThread({ threadId: aliased.threadId, body: 'Ping' })
  if (followUp instanceof Error) throw followUp
  expect({
    results: [plain, aliased, domainWide].map((r) => (r instanceof Error ? r.message : `${r.from} ${r.threadId.replace(/\d.*/, '')}`)),
    foreign: foreign instanceof Error ? foreign.message : 'sent',
    sends: r2.sends.map((s) => `${s.from} -> ${s.recipients.join(', ')}`),
    places: r2.places(),
  }).toMatchInlineSnapshot(`
    {
      "foreign": "Invalid --from: me@other.org is not on example.com. This account can send from any address @example.com.",
      "places": [
        "alice/sent",
        "alice/sent",
        "alice/sent",
        "hello/sent",
      ],
      "results": [
        "alice@example.com alice:sent:",
        "sales@example.com alice:sent:",
        "hello@example.com hello:sent:",
      ],
      "sends": [
        "alice@example.com -> bob@other.org",
        "sales@example.com -> bob@other.org",
        "hello@example.com -> bob@other.org",
        "alice@example.com -> bob@other.org",
      ],
    }
  `)
})

test('message IDs keep working after a move and never resolve in another mailbox', async () => {
  const r2 = createFakeR2()
  // Same stamp in two mailboxes: the ID's mailbox decides.
  const stamp = newStamp(START_MS)
  storeInbound(r2, { subject: 'For hello', at: START_MS, mailbox: 'hello', stamp })
  storeInbound(r2, { subject: 'For alice', at: START_MS, mailbox: 'alice', stamp })
  const client = r2.client()
  const read = async (id: string) => {
    const message = await client.getMessage({ messageId: id })
    return message instanceof Error ? message.message.replace(stamp, '<stamp>') : message.subject
  }

  expect(await client.archive({ threadIds: [`alice:inbox:${stamp}`] })).toBe(undefined)
  expect(await client.trash({ threadId: `alice:inbox:${stamp}` })).toBe(undefined)
  expect({
    alice: await read(`alice:inbox:${stamp}`),
    hello: await read(`hello:inbox:${stamp}`),
    bob: await read(`bob:inbox:${stamp}`),
    places: r2.places(),
  }).toMatchInlineSnapshot(`
    {
      "alice": "For alice",
      "bob": "message bob:inbox:<stamp> not found",
      "hello": "For hello",
      "places": [
        "alice/trash",
        "hello/inbox",
      ],
    }
  `)
})

test('list skips stray objects and broken indexes instead of crashing', async () => {
  const r2 = createFakeR2()
  await deliver(r2, { rcpt: 'hello@example.com', mailFrom: 'a@b.org', headers: { From: 'a@b.org', Subject: 'Real' }, at: START_MS })
  const body = new TextEncoder().encode('Subject: x\r\n\r\n')
  r2.objects.set(`${DOMAIN}/hello/inbox/notes.txt`, { body })
  r2.objects.set(`${DOMAIN}/hello/inbox/README`, { body })
  r2.objects.set(`${DOMAIN}/Bad Box/inbox/${newStamp(START_MS)}.e30`, { body })
  r2.objects.set(`${DOMAIN}/hello/inbox/${newStamp(START_MS - MINUTE_MS)}.${Buffer.from('null').toString('base64url')}`, { body })
  r2.objects.set(`${DOMAIN}/hello/inbox/${newStamp(START_MS - 2 * MINUTE_MS)}.${Buffer.from('[1]').toString('base64url')}`, { body })
  const list = await r2.client().listThreads()
  if (list instanceof Error) throw list
  expect(list.threads.map((t) => t.subject)).toMatchInlineSnapshot(`
    [
      "Real",
      "(no subject)",
      "(no subject)",
    ]
  `)
})

test('filters: from, to, subject and deliveredto operators', async () => {
  const r2 = createFakeR2()
  await deliver(r2, { rcpt: 'sales@example.com', mailFrom: 'x@acme.org', headers: { From: 'Ann <ann@acme.org>', To: 'team@example.com', Subject: 'Order 42 ready' }, at: START_MS })
  await deliver(r2, { rcpt: 'support@example.com', mailFrom: 'x@acme.org', headers: { From: 'Bob <bob@other.org>', To: 'sales@example.com', Subject: 'Order 43' }, at: START_MS + MINUTE_MS })
  const client = r2.client()
  const subjects = async (query: string) => {
    const list = await client.listThreads({ query })
    if (list instanceof Error) throw list
    return list.threads.map((t) => t.subject)
  }
  expect({
    from: await subjects('from:ann@acme.org'),
    fromAndSubject: await subjects('from:ann subject:"order 42"'),
    toHeaderOrAlias: await subjects('to:sales@example.com'),
    deliveredTo: await subjects('deliveredto:sales@example.com'),
    plain: await subjects('order'),
    both: await subjects('acme order'),
  }).toMatchInlineSnapshot(`
    {
      "both": [
        "Order 42 ready",
      ],
      "deliveredTo": [
        "Order 42 ready",
      ],
      "from": [
        "Order 42 ready",
      ],
      "fromAndSubject": [
        "Order 42 ready",
      ],
      "plain": [
        "Order 43",
        "Order 42 ready",
      ],
      "toHeaderOrAlias": [
        "Order 43",
        "Order 42 ready",
      ],
    }
  `)
})

test('filtered list reads fixed batches and pages without skipping matches', async () => {
  const r2 = createFakeR2()
  const matching = new Set([3, 4, 5, 50, 51, 99, 100, 101, 250, 400, 401, 402, 403, 404, 405, 406, 407, 408, 409, 410, 600, 700, 800, 801, 900, 950, 970, 980, 990, 999])
  for (let i = 0; i < 1000; i++) storeInbound(r2, { subject: matching.has(i) ? `Invoice ${i}` : `Newsletter ${i}`, at: START_MS - i * MINUTE_MS })
  const client = r2.client('hello@example.com')

  const first = await client.listThreads({ query: 'invoice', maxResults: 25 })
  if (first instanceof Error) throw first
  const firstCalls = r2.lists.length
  const second = await client.listThreads({ query: 'invoice', maxResults: 25, pageToken: first.nextPageToken ?? undefined })
  if (second instanceof Error) throw second
  const found = [...first.threads, ...second.threads].map((t) => Number(t.subject.split(' ')[1]))
  expect(found).toEqual([...matching])
  expect({ first: first.threads.length, second: second.threads.length, end: second.nextPageToken, firstCalls, secondCalls: r2.lists.length - firstCalls }).toMatchInlineSnapshot(`
    {
      "end": null,
      "first": 25,
      "firstCalls": 18,
      "second": 5,
      "secondCalls": 2,
    }
  `)
})

test('a filtered page with no match still returns a token to the rest of the folder', async () => {
  const r2 = createFakeR2()
  for (let i = 0; i <= 1000; i++) storeInbound(r2, { subject: i === 1000 ? 'Invoice old' : `Newsletter ${i}`, at: START_MS - i * MINUTE_MS })
  const client = r2.client('hello@example.com')
  const first = await client.listThreads({ query: 'invoice' })
  if (first instanceof Error) throw first
  const second = await client.listThreads({ query: 'invoice', pageToken: first.nextPageToken ?? undefined })
  if (second instanceof Error) throw second
  expect({ first: first.threads.length, hasToken: first.nextPageToken !== null, second: second.threads.map((t) => t.subject), calls: r2.lists.length }).toMatchInlineSnapshot(`
    {
      "calls": 12,
      "first": 0,
      "hasToken": true,
      "second": [
        "Invoice old",
      ],
    }
  `)
})

test('domain-wide filtered pages merge mailboxes newest first without skipping matches', async () => {
  const r2 = createFakeR2()
  // Dense matches in one mailbox, rare ones behind 1000+ messages in another.
  const expected: Array<{ subject: string; at: number }> = []
  for (let i = 0; i < 1200; i++) {
    const at = START_MS - i * MINUTE_MS
    const mailbox = i % 3 === 0 ? 'alice' : i % 3 === 1 ? 'bob' : 'carol'
    const match = mailbox === 'alice' ? i % 9 === 0 : mailbox === 'bob' ? i > 1100 : i === 5
    const subject = `${match ? 'Invoice' : 'Newsletter'} ${mailbox} ${i}`
    storeInbound(r2, { subject, at, mailbox })
    if (match) expected.push({ subject, at })
  }
  const pages = await listAll(r2.client(), { query: 'invoice', maxResults: 25 })
  expect(pages.flat()).toEqual(expected.map((e) => e.subject))
  expect(pages.map((p) => p.length)).toMatchInlineSnapshot(`
    [
      25,
      25,
      25,
      25,
      25,
      25,
      18,
    ]
  `)
})

test('arrivals start with one mailbox list plus one list per mailbox, catch late mail, also in a new mailbox, and replay by position', async () => {
  const r2 = createFakeR2()
  for (let i = 0; i < 1000; i++) storeInbound(r2, { subject: `Newsletter ${i}`, at: START_MS - i * MINUTE_MS })
  const client = r2.client()
  const start = await client.listArrivals({ folder: 'inbox', position: null, limit: 100 })
  if (start instanceof Error) throw start
  const startCalls = r2.lists.length
  // Stamped 10 seconds before the newest seen message, but stored after the start listed.
  storeInbound(r2, { subject: 'Invoice late', at: START_MS - 10_000 })
  storeInbound(r2, { subject: 'Invoice new alias', at: START_MS - 20_000, mailbox: 'new' })
  storeInbound(r2, { subject: 'Newsletter new', at: START_MS + 5_000 })
  const subjects = (page: Awaited<ReturnType<typeof client.listArrivals>>) => {
    if (page instanceof Error) throw page
    return { subjects: page.arrivals.map((a) => `${a.address}: ${a.message.subject}`), hasMore: page.hasMore }
  }
  const first = await client.listArrivals({ folder: 'inbox', position: start.position, query: 'invoice', limit: 2 })
  if (first instanceof Error) throw first
  const rest = await client.listArrivals({ folder: 'inbox', position: first.position, query: 'invoice', limit: 2 })
  const replay = await client.listArrivals({ folder: 'inbox', position: start.position, query: 'invoice', limit: 100 })
  expect({ startCalls, first: subjects(first), rest: subjects(rest), replay: subjects(replay) }).toMatchInlineSnapshot(`
    {
      "first": {
        "hasMore": true,
        "subjects": [
          "new@example.com: Invoice new alias",
          "hello@example.com: Invoice late",
        ],
      },
      "replay": {
        "hasMore": false,
        "subjects": [
          "new@example.com: Invoice new alias",
          "hello@example.com: Invoice late",
        ],
      },
      "rest": {
        "hasMore": false,
        "subjects": [],
      },
      "startCalls": 2,
    }
  `)
})

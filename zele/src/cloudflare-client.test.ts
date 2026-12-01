// CloudflareMailClient against an in-memory R2 bucket that follows the REST list contract
// (prefix, start_after, cursor, per_page, is_truncated). Inbound mail goes through the real WORKER_JS.

import type Cloudflare from 'cloudflare'
import { afterEach, expect, test, vi } from 'vitest'
import { BUCKET_NAME, WORKER_JS, encodeKeyIndex, newStamp } from './cloudflare-api.js'
import { CloudflareMailClient } from './cloudflare-client.js'

const DOMAIN = 'example.com'
const MINUTE_MS = 60_000
const START_MS = Date.parse('2026-11-01T00:00:00Z')

afterEach(() => {
  vi.useRealTimers()
})

type ListParams = { prefix?: string; per_page?: number; cursor?: string; start_after?: string }

function createFakeR2() {
  const objects = new Map<string, { body: Uint8Array; customMetadata?: Record<string, string> }>()
  const sends: Array<{ from: string; recipients: string[]; mime: string }> = []
  let listCalls = 0
  const hooks: { onList?: (params: ListParams) => void } = {}

  const list = async (bucket: string, params: ListParams) => {
    expect(bucket).toBe(BUCKET_NAME)
    listCalls++
    hooks.onList?.(params)
    const perPage = params.per_page ?? 20
    expect(perPage).toBeLessThanOrEqual(1000)
    const after = params.cursor ? Buffer.from(params.cursor, 'base64url').toString() : params.start_after
    const keys = [...objects.keys()].sort().filter((k) => k.startsWith(params.prefix ?? '') && (after === undefined || k > after))
    const page = keys.slice(0, perPage)
    const truncated = keys.length > perPage
    return {
      result: page.map((key) => ({ key, custom_metadata: objects.get(key)!.customMetadata })),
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
    get listCalls() {
      return listCalls
    },
    /** Runs at the start of each list call, before the page is computed. */
    hooks,
    client(email = `hello@${DOMAIN}`) {
      return new CloudflareMailClient({
        account: { email, appId: 'cloudflare', accountType: 'cloudflare', capabilities: ['mail'] },
        loadAccess: async () => ({ cf: cf as unknown as Cloudflare, accountId: 'account', domain: DOMAIN }),
      })
    },
  }
}

type FakeR2 = ReturnType<typeof createFakeR2>

let workerModule: Promise<{ default: { email: (message: unknown, env: unknown) => Promise<void> } }> | null = null

/** Delivers one message through the real Worker at a fixed clock time. */
async function deliver(r2: FakeR2, { rcpt, mailFrom, headers, at }: { rcpt: string; mailFrom: string; headers: Record<string, string>; at: number }) {
  workerModule ??= import(`data:text/javascript,${encodeURIComponent(WORKER_JS)}`)
  const worker = await workerModule
  const raw = Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\nbody'
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(at)
  await worker.default.email(
    { from: mailFrom, to: rcpt, headers: new Headers(headers), raw: new Response(raw).body },
    {
      ZELE_WORKER_VERSION: '3',
      MAIL: {
        put: async (key: string, body: ArrayBuffer, options: { customMetadata?: Record<string, string> }) => {
          r2.objects.set(key, { body: new Uint8Array(body), customMetadata: options.customMetadata })
        },
      },
    },
  )
  vi.useRealTimers()
}

/** Fast fixture for big mailboxes: writes the key the Worker would write, without the Worker. */
function storeInbound(r2: FakeR2, { subject, at }: { subject: string; at: number }) {
  const headers: Record<string, string> = { from: 'news@shop.example', to: `hello@${DOMAIN}`, subject }
  const index = encodeKeyIndex({ get: (name) => headers[name], envelope: { rt: `hello@${DOMAIN}`, mf: 'bounce@shop.example' } })
  r2.objects.set(`${DOMAIN}/inbox/${newStamp(at)}.${index}`, { body: new TextEncoder().encode(`Subject: ${subject}\r\n\r\nbody`) })
}

test('reply comes from the delivered alias and reaches a same-domain colleague, whatever the To header says', async () => {
  const r2 = createFakeR2()
  await deliver(r2, {
    rcpt: 'support@example.com',
    mailFrom: 'bob@example.com',
    headers: { From: 'Bob <bob@example.com>', To: 'ceo@example.com', Subject: 'Printer', 'Message-ID': '<m1@example.com>' },
    at: START_MS,
  })
  const client = r2.client()
  const list = await client.listThreads()
  if (list instanceof Error) throw list
  expect(list.threads.map((t) => ({ from: t.from.email, deliveredTo: t.deliveredTo }))).toMatchInlineSnapshot(`
    [
      {
        "deliveredTo": "support@example.com",
        "from": "bob@example.com",
      },
    ]
  `)

  const sent = await client.sendInThread({ threadId: list.threads[0]!.id, body: 'On it' })
  if (sent instanceof Error) throw sent
  expect(r2.sends.map(({ from, recipients }) => ({ from, recipients }))).toMatchInlineSnapshot(`
    [
      {
        "from": "support@example.com",
        "recipients": [
          "bob@example.com",
        ],
      },
    ]
  `)

  // Replying to our own Sent copy goes to its recipient, from the address that sent it.
  const reply = await client.sendInThread({ threadId: sent.message.threadId, body: 'Any news?' })
  if (reply instanceof Error) throw reply
  expect(r2.sends.slice(1).map(({ from, recipients }) => ({ from, recipients }))).toMatchInlineSnapshot(`
    [
      {
        "from": "support@example.com",
        "recipients": [
          "bob@example.com",
        ],
      },
    ]
  `)
})

test('message IDs keep working after a move', async () => {
  const r2 = createFakeR2()
  await deliver(r2, { rcpt: 'hello@example.com', mailFrom: 'a@b.org', headers: { From: 'a@b.org', Subject: 'Move me' }, at: START_MS })
  const client = r2.client()
  const list = await client.listThreads()
  if (list instanceof Error) throw list
  const inboxId = list.threads[0]!.id

  expect(await client.archive({ threadIds: [inboxId] })).toBe(undefined)
  const archived = await client.listThreads({ folder: 'archive' })
  if (archived instanceof Error) throw archived
  const archiveId = archived.threads[0]!.id
  expect(archiveId.split(':')[1]).toBe(inboxId.split(':')[1])

  const read = await client.getMessage({ messageId: inboxId })
  if (read instanceof Error) throw read
  expect(read.subject).toBe('Move me')
  expect(await client.trash({ threadId: inboxId })).toBe(undefined)
  expect([...r2.objects.keys()].map((k) => k.split('/')[1])).toEqual(['trash'])
})

test('list skips stray objects and broken indexes instead of crashing', async () => {
  const r2 = createFakeR2()
  await deliver(r2, { rcpt: 'hello@example.com', mailFrom: 'a@b.org', headers: { From: 'a@b.org', Subject: 'Real' }, at: START_MS })
  const body = new TextEncoder().encode('Subject: x\r\n\r\n')
  r2.objects.set(`${DOMAIN}/inbox/notes.txt`, { body })
  r2.objects.set(`${DOMAIN}/inbox/README`, { body })
  r2.objects.set(`${DOMAIN}/inbox/${newStamp(START_MS - MINUTE_MS)}.${Buffer.from('null').toString('base64url')}`, { body })
  r2.objects.set(`${DOMAIN}/inbox/${newStamp(START_MS - 2 * MINUTE_MS)}.${Buffer.from('[1]').toString('base64url')}`, { body })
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
  const client = r2.client()

  const first = await client.listThreads({ query: 'invoice', maxResults: 25 })
  if (first instanceof Error) throw first
  const firstCalls = r2.listCalls
  const second = await client.listThreads({ query: 'invoice', maxResults: 25, pageToken: first.nextPageToken ?? undefined })
  if (second instanceof Error) throw second
  const found = [...first.threads, ...second.threads].map((t) => Number(t.subject.split(' ')[1]))
  expect(found).toEqual([...matching])
  expect({ first: first.threads.length, second: second.threads.length, end: second.nextPageToken, firstCalls, secondCalls: r2.listCalls - firstCalls }).toMatchInlineSnapshot(`
    {
      "end": null,
      "first": 25,
      "firstCalls": 10,
      "second": 5,
      "secondCalls": 1,
    }
  `)
})

test('a filtered page with no match still returns a token to the rest of the folder', async () => {
  const r2 = createFakeR2()
  for (let i = 0; i <= 1000; i++) storeInbound(r2, { subject: i === 1000 ? 'Invoice old' : `Newsletter ${i}`, at: START_MS - i * MINUTE_MS })
  const client = r2.client()
  const first = await client.listThreads({ query: 'invoice' })
  if (first instanceof Error) throw first
  const second = await client.listThreads({ query: 'invoice', pageToken: first.nextPageToken ?? undefined })
  if (second instanceof Error) throw second
  expect({ first: first.threads.length, hasToken: first.nextPageToken !== null, second: second.threads.map((t) => t.subject), calls: r2.listCalls }).toMatchInlineSnapshot(`
    {
      "calls": 11,
      "first": 0,
      "hasToken": true,
      "second": [
        "Invoice old",
      ],
    }
  `)
})

test('watch seeds with one list call and catches mail stored late with an older stamp', async () => {
  const r2 = createFakeR2()
  for (let i = 0; i < 1000; i++) storeInbound(r2, { subject: `Newsletter ${i}`, at: START_MS - i * MINUTE_MS })
  // A list from the top of the folder (no start_after or cursor) after the first one is the first poll.
  let topLists = 0
  let seedCalls = 0
  r2.hooks.onList = (params) => {
    if (params.start_after || params.cursor) return
    topLists++
    if (topLists !== 2) return
    seedCalls = r2.listCalls - 1
    // Stamped 10 seconds before the newest seen message, but stored after the seed listed.
    storeInbound(r2, { subject: 'Invoice late', at: START_MS - 10_000 })
  }
  const controller = new AbortController()
  const watch = r2.client().watchInbox({ query: 'invoice', intervalMs: 0, signal: controller.signal })
  const result = await watch.next()
  controller.abort()
  await watch.return(undefined)
  expect(result.done).toBe(false)
  expect({ seedCalls, subject: result.value?.type === 'new_message' ? result.value.message.subject : null }).toMatchInlineSnapshot(`
    {
      "seedCalls": 1,
      "subject": "Invoice late",
    }
  `)
})

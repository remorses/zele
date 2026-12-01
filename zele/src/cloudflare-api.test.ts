import { expect, test } from 'vitest'
import { WORKER_JS, decodeKeyIndex, encodeKeyIndex, parseObjectKey, parseThreadId, rawHeaderGetter, stampTime } from './cloudflare-api.js'

// The Worker and the CLI must write the same key index, or list output differs by folder.
async function runWorker({ to, headers }: { to: string; headers: Record<string, string> }) {
  const worker = await import(`data:text/javascript,${encodeURIComponent(WORKER_JS)}`)
  const puts: Array<{ key: string; options: unknown }> = []
  await worker.default.email(
    { to, headers: new Headers(headers), raw: new Response('Subject: x\r\n\r\nbody').body },
    { ZELE_WORKER_VERSION: '2', MAIL: { put: async (key: string, _raw: ArrayBuffer, options: unknown) => puts.push({ key, options }) } },
  )
  return puts
}

test('Worker key and CLI key index agree, and decode to the list fields', async () => {
  const headers = {
    from: '=?UTF-8?B?VG9tbcOy?= <tommy@example.com>',
    to: 'support@agents.example',
    subject: 'Order   #42\t ready',
    'content-type': 'multipart/mixed; boundary=x',
  }
  const [put] = await runWorker({ to: 'Support@Agents.Example', headers })
  const parsed = parseObjectKey(put!.key)!
  expect(put!.key.startsWith('agents.example/inbox/')).toBe(true)
  expect(Math.abs(stampTime(parsed.stamp).getTime() - Date.now())).toBeLessThan(5_000)
  expect(put!.options).toMatchInlineSnapshot(`
    {
      "customMetadata": {
        "v": "2",
      },
      "httpMetadata": {
        "contentType": "message/rfc822",
      },
    }
  `)
  expect(decodeKeyIndex(parsed.index)).toMatchInlineSnapshot(`
    {
      "f": "=?UTF-8?B?VG9tbcOy?= <tommy@example.com>",
      "m": 1,
      "s": "Order #42 ready",
      "t": "support@agents.example",
    }
  `)

  const raw = [
    'From: =?UTF-8?B?VG9tbcOy?= <tommy@example.com>',
    'To: support@agents.example',
    'Subject: Order   #42',
    '\t ready',
    'Content-Type: multipart/mixed; boundary=x',
    '',
    'body',
  ].join('\r\n')
  expect(encodeKeyIndex(rawHeaderGetter(raw))).toBe(parsed.index)
})

test('long headers are cut so the key stays under the R2 limit', async () => {
  const [put] = await runWorker({ to: 'a@example.com', headers: { subject: 'é'.repeat(500), to: Array.from({ length: 40 }, (_, i) => `user${i}@example.com`).join(', ') } })
  const index = decodeKeyIndex(parseObjectKey(put!.key)!.index)
  expect(new TextEncoder().encode(put!.key).length).toBeLessThanOrEqual(1024)
  expect({ subjectChars: index.s?.length, toChars: index.t?.length }).toMatchInlineSnapshot(`
    {
      "subjectChars": 200,
      "toChars": 181,
    }
  `)
})

test('thread IDs', () => {
  expect(parseThreadId('inbox:8203871234618-491ced87')).toMatchInlineSnapshot(`
    {
      "folder": "inbox",
      "stamp": "8203871234618-491ced87",
    }
  `)
  expect(parseThreadId('drafts:8203871234618-491ced87')).toBe(null)
  expect(parseThreadId('INBOX:123')).toBe(null)
})

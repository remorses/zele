import { expect, test } from 'vitest'
import { WORKER_JS, decodeKeyIndex, encodeKeyIndex, mailProviderConflict, parseObjectKey, parseThreadId, rawHeaderGetter, stampTime } from './cloudflare-api.js'

// The Worker and the CLI must write the same key index, or list output differs by folder.
async function runWorker({ to, from = 'bounce@sender.example', headers }: { to: string; from?: string; headers: Record<string, string> }) {
  const worker = await import(`data:text/javascript,${encodeURIComponent(WORKER_JS)}`)
  const puts: Array<{ key: string; options: unknown }> = []
  await worker.default.email(
    { from, to, headers: new Headers(headers), raw: new Response('Subject: x\r\n\r\nbody').body },
    { ZELE_WORKER_VERSION: '3', MAIL: { put: async (key: string, _raw: ArrayBuffer, options: unknown) => puts.push({ key, options }) } },
  )
  return puts
}

test('Worker key and CLI key index agree, and decode to the list and envelope fields', async () => {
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
        "v": "3",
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
      "mf": "bounce@sender.example",
      "rt": "Support@Agents.Example",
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
  expect(encodeKeyIndex({ get: rawHeaderGetter(raw), envelope: { rt: 'Support@Agents.Example', mf: 'bounce@sender.example' } })).toBe(parsed.index)
})

test('broken indexes and stray keys decode to nothing', () => {
  const b64 = (text: string) => Buffer.from(text).toString('base64url')
  expect([b64('null'), b64('[1]'), b64('5'), b64('{"f":3,"s":"ok","m":2}'), 'not base64!', b64('{')].map(decodeKeyIndex)).toMatchInlineSnapshot(`
    [
      {},
      {},
      {},
      {
        "s": "ok",
      },
      {},
      {},
    ]
  `)
  expect(['example.com/inbox/notes.txt', 'example.com/inbox/README', 'example.com/inbox/123.abc'].map(parseObjectKey)).toEqual([null, null, null])
})

test('long headers are cut so the key stays under the R2 limit', async () => {
  const headers = { subject: 'é'.repeat(500), to: Array.from({ length: 40 }, (_, i) => `user${i}@example.com`).join(', '), from: '\u0001'.repeat(300) }
  const [put] = await runWorker({ to: 'a@example.com', headers })
  const index = decodeKeyIndex(parseObjectKey(put!.key)!.index)
  expect(new TextEncoder().encode(put!.key).length).toBeLessThanOrEqual(1024)
  expect({ subjectChars: index.s?.length, toChars: index.t?.length }).toMatchInlineSnapshot(`
    {
      "subjectChars": 200,
      "toChars": 130,
    }
  `)

  // Envelope addresses at the SMTP maximum are kept whole; header fields give way.
  const rt = `${'r'.repeat(241)}@example.com`
  const mf = `${'m'.repeat(241)}@example.org`
  const [long] = await runWorker({ to: rt, from: mf, headers })
  const longIndex = decodeKeyIndex(parseObjectKey(long!.key)!.index)
  expect(new TextEncoder().encode(long!.key).length).toBeLessThanOrEqual(1024)
  expect({ rt: longIndex.rt === rt, mf: longIndex.mf === mf, kept: Object.keys(longIndex) }).toMatchInlineSnapshot(`
    {
      "kept": [
        "rt",
        "mf",
      ],
      "mf": true,
      "rt": true,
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

// Email Routing replaces the MX records of the host it is enabled on, so setup must stop first.
test('setup refuses a host that receives mail through another provider', () => {
  const google = [{ exchange: 'aspmx.l.google.com', priority: 1 }, { exchange: 'ALT1.ASPMX.L.GOOGLE.COM.', priority: 5 }]
  expect(mailProviderConflict({ domain: 'example.com', records: google })?.message).toMatchInlineSnapshot(`"example.com already receives mail through another provider (MX: aspmx.l.google.com, alt1.aspmx.l.google.com). Setup stopped before changing anything, because Cloudflare Email Routing would replace these MX records. Keep your existing mail and set up a subdomain with no MX records instead: zele domain setup mail.example.com"`)
  expect(mailProviderConflict({ domain: 'mail.example.com', records: google })?.message).toMatchInlineSnapshot(`"mail.example.com already receives mail through another provider (MX: aspmx.l.google.com, alt1.aspmx.l.google.com). Setup stopped before changing anything, because Cloudflare Email Routing would replace these MX records. Keep your existing mail and set up a subdomain with no MX records instead: zele domain setup inbox.example.com"`)
  // Mixed records still route part of the mail to the other provider.
  const mixed = [{ exchange: 'route1.mx.cloudflare.net', priority: 1 }, { exchange: 'mx.zoho.eu', priority: 10 }]
  expect(mailProviderConflict({ domain: 'support.example.com', records: mixed })?.message).toMatchInlineSnapshot(`"support.example.com already receives mail through another provider (MX: mx.zoho.eu). Setup stopped before changing anything, because Cloudflare Email Routing would replace these MX records. Keep your existing mail and set up a subdomain with no MX records instead: zele domain setup mail.support.example.com"`)
  // Cloudflare Email Security is another provider, not Email Routing.
  const emailSecurity = [{ exchange: 'mxa.global.inbound.cf-emailsecurity.net', priority: 10 }]
  expect(mailProviderConflict({ domain: 'example.com', records: emailSecurity })).not.toBe(null)

  // Email Routing MX records: rerun or another routing user. ensureRouting checks rule ownership.
  const routing = [{ exchange: 'amir.mx.cloudflare.net', priority: 13 }, { exchange: 'linda.mx.cloudflare.net.', priority: 86 }]
  expect(mailProviderConflict({ domain: 'example.com', records: routing })).toBe(null)
  // No MX, or a null MX ("0 ."), means the host receives no mail.
  expect(mailProviderConflict({ domain: 'example.com', records: [] })).toBe(null)
  expect(mailProviderConflict({ domain: 'example.com', records: [{ exchange: '', priority: 0 }] })).toBe(null)
})

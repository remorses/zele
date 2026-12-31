import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { expect, test } from 'vitest'
import { receiveEmail } from '../../domain-worker/src/mail.ts'
import { WORKER_VERSION, appPasswordKey, forwardKey, normalizeForwardAddresses, decodeKeyIndex, generateAppPassword, hashAppSecret, parseAppPassword, parseAppPasswordKey, decodeMailbox, encodeMailbox, mailProviderConflict, messageKey, parseObjectKey, parseThreadId, pickRoutingMode, rawHeaderGetter, stampTime } from './cloudflare-api.js'

// The Worker and the CLI must write the same key index, or list output differs by folder.
async function runWorker({ to, from = 'bounce@sender.example', headers, stored = {}, failForward = [] }: {
  to: string
  from?: string
  headers: Record<string, string>
  stored?: Record<string, string>
  failForward?: string[]
}) {
  const puts: Array<{ key: string; options: unknown }> = []
  const rejects: string[] = []
  const forwarded: string[] = []
  await receiveEmail(
    {
      from,
      to,
      headers: new Headers(headers),
      raw: new Response('Subject: x\r\n\r\nbody').body!,
      setReject: (reason: string) => rejects.push(reason),
      forward: async (rcptTo: string) => {
        if (failForward.includes(rcptTo)) throw new Error('destination address not verified')
        forwarded.push(rcptTo)
      },
    },
    {
      ZELE_WORKER_VERSION: String(WORKER_VERSION),
      MAIL: {
        put: async (key: string, _raw: ArrayBuffer, options: unknown) => puts.push({ key, options }),
        get: async (key: string) => (key in stored ? { text: async () => stored[key]! } : null),
      },
    },
  )
  return Object.assign(puts, { rejects, forwarded })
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
  expect(put!.key.startsWith('agents.example/support/inbox/')).toBe(true)
  expect({ mailbox: parsed.mailbox, folder: parsed.folder }).toEqual({ mailbox: 'support', folder: 'inbox' })
  expect(Math.abs(stampTime(parsed.stamp).getTime() - Date.now())).toBeLessThan(5_000)
  expect(put!.options).toMatchInlineSnapshot(`
    {
      "customMetadata": {
        "v": "11",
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
      "u": 1,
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
  const cliKey = messageKey({ domain: 'agents.example', mailbox: 'support', folder: 'inbox', stamp: parsed.stamp, get: rawHeaderGetter(raw), envelope: { unread: true, rt: 'Support@Agents.Example', mf: 'bounce@sender.example' } })
  expect(cliKey).toBe(put!.key)
})

test('mailbox segments: any local part becomes one safe, reversible key segment', async () => {
  const locals = ['Alice', 'a.b+tag', 'a/b', 'x:y', '100%', '..', '"quoted name"', 'josé']
  const encoded = locals.map((local) => encodeMailbox(`${local}@example.com`))
  expect(encoded).toMatchInlineSnapshot(`
    [
      "alice",
      "a.b+tag",
      "a%2Fb",
      "x%3Ay",
      "100%25",
      "..",
      "%22quoted%20name%22",
      "jos%C3%A9",
    ]
  `)
  expect(encoded.map((e) => decodeMailbox(e!))).toEqual(locals.map((l) => l.toLowerCase()))
  // Never parsed as path or ID separators, never empty, never longer than the key budget allows.
  expect(encoded.every((e) => !/[/:]/.test(e!))).toBe(true)
  expect([encodeMailbox('@example.com'), encodeMailbox('nodomain'), encodeMailbox(`${'/'.repeat(65)}@example.com`)]).toEqual([null, null, null])
  expect(['a/b', 'A', '', '%2f', '%zz'].map(decodeMailbox)).toEqual([null, null, null, null, null])

  // The Worker bounces what it cannot store instead of dropping it.
  const rejected = await runWorker({ to: `${'%'.repeat(80)}@example.com`, headers: {} })
  expect({ stored: rejected.length, rejects: rejected.rejects }).toMatchInlineSnapshot(`
    {
      "rejects": [
        "Mailbox name too long",
      ],
      "stored": 0,
    }
  `)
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
  const stamp = '8203871234618-491ced87'
  expect([
    'example.com/hello/inbox/notes.txt',
    'example.com/hello/inbox/README',
    'example.com/hello/inbox/123.abc',
    `example.com/inbox/${stamp}.e30`,
    `example.com/Hello/inbox/${stamp}.e30`,
    `example.com/hello/spam/${stamp}.e30`,
    `example.com/hello/inbox/x/${stamp}.e30`,
  ].map(parseObjectKey)).toEqual([null, null, null, null, null, null, null])
})

test('long headers are cut so the key stays under the R2 limit', async () => {
  const headers = { subject: 'é'.repeat(500), to: Array.from({ length: 40 }, (_, i) => `user${i}@example.com`).join(', '), from: '\u0001'.repeat(300) }
  const [put] = await runWorker({ to: 'a@example.com', headers })
  const index = decodeKeyIndex(parseObjectKey(put!.key)!.index)
  expect(new TextEncoder().encode(put!.key).length).toBeLessThanOrEqual(1024)
  expect({ subjectChars: index.s?.length, toChars: index.t?.length }).toMatchInlineSnapshot(`
    {
      "subjectChars": 200,
      "toChars": 200,
    }
  `)

  // Envelope addresses at the SMTP maximum are kept whole; header fields give way.
  const rt = `${'r'.repeat(64)}@example.com`
  const mf = `${'m'.repeat(241)}@example.org`
  const [long] = await runWorker({ to: rt, from: mf, headers })
  const longIndex = decodeKeyIndex(parseObjectKey(long!.key)!.index)
  expect(new TextEncoder().encode(long!.key).length).toBeLessThanOrEqual(1024)
  expect({ rt: longIndex.rt === rt, mf: longIndex.mf === mf, kept: Object.keys(longIndex) }).toMatchInlineSnapshot(`
    {
      "kept": [
        "rt",
        "mf",
        "s",
        "u",
      ],
      "mf": true,
      "rt": true,
    }
  `)

  // Longest domain and mailbox: the key still fits after a move to the longest folder name.
  const domain = `${'d'.repeat(60)}.${'e'.repeat(60)}.${'f'.repeat(60)}.${'g'.repeat(60)}.example`
  const [worst] = await runWorker({ to: `${'%'.repeat(64)}@${domain}`, from: mf, headers })
  const archived = worst!.key.replace('/inbox/', '/archive/')
  expect({
    bytes: new TextEncoder().encode(archived).length <= 1024,
    kept: Object.keys(decodeKeyIndex(parseObjectKey(archived)!.index)),
  }).toMatchInlineSnapshot(`
    {
      "bytes": true,
      "kept": [
        "mf",
        "u",
      ],
    }
  `)
})

test('thread IDs carry the mailbox', () => {
  expect(parseThreadId('a%2Fb:inbox:8203871234618-491ced87')).toMatchInlineSnapshot(`
    {
      "folder": "inbox",
      "mailbox": "a%2Fb",
      "stamp": "8203871234618-491ced87",
    }
  `)
  expect([
    'inbox:8203871234618-491ced87',
    'hello:spam:8203871234618-491ced87',
    'Hello:inbox:8203871234618-491ced87',
    'hello:INBOX:123',
    'a:b:inbox:8203871234618-491ced87',
  ].map(parseThreadId)).toEqual([null, null, null, null, null])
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

test('setup reruns keep the live routing mode unless a flag asks for another', () => {
  const pick = (requested: 'catch-all' | 'address' | undefined, apex: boolean, catchAllIsOurs: boolean, addressRuleIsOurs: boolean) =>
    pickRoutingMode({ requested, apex, catchAllIsOurs, addressRuleIsOurs })
  expect({
    firstSetup: pick(undefined, true, false, false),
    rerunCatchAll: pick(undefined, true, true, false),
    rerunAddressOnly: pick(undefined, true, false, true),
    switchToCatchAll: pick('catch-all', true, false, true),
    switchToAddress: pick('address', true, true, false),
    subdomain: pick(undefined, false, false, false),
  }).toMatchInlineSnapshot(`
    {
      "firstSetup": "catch-all",
      "rerunAddressOnly": "address",
      "rerunCatchAll": "catch-all",
      "subdomain": "address",
      "switchToAddress": "address",
      "switchToCatchAll": "catch-all",
    }
  `)
})

test('domain status reports a failed or unfinished detached setup and exits 1', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zele-domain-status-'))
  const status = () =>
    promisify(execFile)('bun', ['src/cli.ts', 'domain', 'status', 'example.com'], {
      cwd: path.resolve(import.meta.dirname, '..'),
      env: { ...process.env, HOME: home, AI_AGENT: 'opencode' },
      timeout: 15_000,
    }).then(
      (r) => ({ code: 0, out: r.stdout + r.stderr }),
      (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, out: e.stdout + e.stderr }),
    )
  try {
    expect(await status()).toMatchObject({ code: 1, out: expect.stringContaining('example.com is not set up on this machine') })

    const db = new DatabaseSync(path.join(home, '.zele', 'sqlite.db'))
    const insert = (state: string, error: string | null) =>
      db.prepare('INSERT OR REPLACE INTO DomainSetup (domain, status, error, updatedAt) VALUES (?, ?, ?, ?)').run('example.com', state, error, new Date().toISOString())
    insert('failed', 'R2 is not enabled for this Cloudflare account')
    const failed = await status()
    insert('running', null)
    const stopped = await status()
    db.close()
    expect({ failed, stopped }).toMatchInlineSnapshot(`
      {
        "failed": {
          "code": 1,
          "out": "domain: example.com
      last_setup: 'failed: R2 is not enabled for this Cloudflare account'
      # Run setup again: zele domain setup example.com
      ",
        },
        "stopped": {
          "code": 1,
          "out": "domain: example.com
      last_setup: not completed (still running in another terminal, or stopped before it finished)
      # Run setup again: zele domain setup example.com
      ",
        },
      }
    `)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('app passwords: generate, parse what a person types, and key round trip', async () => {
  const generated = generateAppPassword()
  expect(generated.password).toMatch(/^([a-z2-7]{4}-){7}[a-z2-7]{4}$/)
  expect(parseAppPassword(generated.password.toUpperCase().replaceAll('-', ' '))).toEqual({ id: generated.id, secret: generated.secret })
  expect(['short', generated.password + 'a', generated.password.replace(/.$/, '1')].map(parseAppPassword)).toEqual([null, null, null])
  const key = appPasswordKey({ domain: 'example.com', mailbox: 'hello', id: generated.id })
  expect(parseAppPasswordKey(key)).toEqual({ domain: 'example.com', mailbox: 'hello', id: generated.id })
  expect(parseAppPasswordKey('example.com/hello/inbox/x')).toBe(null)
  expect(await hashAppSecret('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})

// WORKER_JS is generated from domain-worker/src. A stale bundle would deploy old Worker code.
test('the Worker bundle is up to date with domain-worker/src', async () => {
  const check = await promisify(execFile)('bun', ['scripts/build.ts', '--check'], { cwd: path.resolve(import.meta.dirname, '../../domain-worker') })
  expect(check.stdout).toContain('up to date')
})

test('Worker stores first, then forwards to the domain list; a failed forward does not throw', async () => {
  const stored = { [forwardKey('example.com')]: JSON.stringify({ v: 1, to: ['ann@gmail.com', 'unverified@example.org'] }) }
  const result = await runWorker({ to: 'redazione@example.com', headers: { subject: 'hi' }, stored, failForward: ['unverified@example.org'] })
  expect({ stored: result.length, forwarded: result.forwarded }).toEqual({ stored: 1, forwarded: ['ann@gmail.com'] })
  // No record, a malformed one, or one that would loop back to the domain: stored, never forwarded.
  expect((await runWorker({ to: 'a@example.com', headers: {} })).forwarded).toEqual([])
  const malformed = ['{nope', 'null', { v: 1, to: ['loop@example.com'] }, { v: 1, to: ['alice@example.org', null] }, { v: 2, to: ['alice@example.org'] }]
  for (const text of malformed.map((m) => (typeof m === 'string' ? m : JSON.stringify(m)))) {
    const run = await runWorker({ to: 'a@example.com', headers: {}, stored: { [forwardKey('example.com')]: text } })
    expect({ stored: run.length, forwarded: run.forwarded }).toEqual({ stored: 1, forwarded: [] })
  }
})

test('forward addresses: split commas, dedupe, refuse loops and bad addresses', () => {
  const run = (addresses: string[]) => {
    const result = normalizeForwardAddresses({ domain: 'example.com', addresses })
    return result instanceof Error ? result.message : result
  }
  expect([
    run(['Ann@Gmail.com, bob@outlook.com', 'ann@gmail.com']),
    run(['hello@example.com']),
    run(['sub@mail.example.com']),
    run(['not an address']),
    run([]),
  ]).toMatchInlineSnapshot(`
    [
      [
        "ann@gmail.com",
        "bob@outlook.com",
      ],
      "hello@example.com is on example.com: forwarding to it would loop. Forward to an address on another domain.",
      [
        "sub@mail.example.com",
      ],
      ""not an address" is not an email address",
      [],
    ]
  `)
})

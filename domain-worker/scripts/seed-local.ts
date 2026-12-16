// Seeds the local wrangler dev state with one mailbox, one app password and three inbox messages,
// for gateway development and tests. Run with the dev server stopped or running: bun scripts/seed-local.ts
// It writes only to .wrangler/state in this folder, never to Cloudflare.

import path from 'node:path'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { appPasswordKey, encodeMailbox, generateAppPassword, hashAppSecret, messageKey, newStamp, type AppPasswordRecord } from '../../zele/src/mail-keys.ts'

const BUCKET = 'zele-domain-mail'
const address = process.argv[2] ?? 'hello@example.test'
const domain = address.slice(address.lastIndexOf('@') + 1)
const mailbox = encodeMailbox(address)
if (mailbox === null) throw new Error(`${address} is not a valid address`)
const root = path.resolve(import.meta.dir, '..')
const scratch = await mkdtemp(path.join(tmpdir(), 'zele-seed-'))

async function put({ key, body, contentType }: { key: string; body: string; contentType: string }) {
  const file = path.join(scratch, 'object')
  await writeFile(file, body)
  const child = Bun.spawn(['bunx', 'wrangler', 'r2', 'object', 'put', `${BUCKET}/${key}`, '--local', '--file', file, '--content-type', contentType], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
  if ((await child.exited) !== 0) throw new Error(`wrangler r2 object put failed for ${key}: ${await new Response(child.stderr).text()}`)
  console.log(`put ${key}`)
}

const generated = generateAppPassword()
const record: AppPasswordRecord = { v: 1, hash: await hashAppSecret(generated.secret), name: 'local seed', createdAt: new Date().toISOString() }
await put({ key: appPasswordKey({ domain, mailbox, id: generated.id }), body: JSON.stringify(record), contentType: 'application/json' })

const messages = [
  { from: 'Ada Lovelace <ada@example.org>', subject: 'First message', text: 'Hello from the seed script.' },
  { from: 'Grace Hopper <grace@example.org>', subject: 'Second message with an umlaut: Grüße', text: 'Line one.\r\nLine two.' },
  { from: 'Linus <linus@example.org>', subject: 'Third message', text: 'The newest one.' },
]
for (const [i, message] of messages.entries()) {
  const stamp = newStamp(Date.now() - (messages.length - i) * 60_000)
  const headers: Record<string, string> = {
    from: message.from,
    to: address,
    subject: message.subject,
    date: new Date().toUTCString(),
    'message-id': `<seed-${i}-${crypto.randomUUID()}@example.org>`,
    'mime-version': '1.0',
    'content-type': 'text/plain; charset=utf-8',
  }
  const raw = Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\r\n') + '\r\n\r\n' + message.text + '\r\n'
  const key = messageKey({ domain, mailbox, folder: 'inbox', stamp, get: (name) => headers[name], envelope: { unread: true, rt: address, mf: 'bounce@example.org' } })
  await put({ key, body: raw, contentType: 'message/rfc822' })
}

console.log('')
console.log(`address:  ${address}`)
console.log(`password: ${generated.password}`)
console.log('worker:   http://127.0.0.1:8799  (bun run dev)')

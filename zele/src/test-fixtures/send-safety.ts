import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { OAuth2Client } from 'googleapis-common'
import { GmailClient } from '../gmail-client.ts'
import { ImapSmtpClient } from '../imap-smtp-client.ts'
import { loadImapCredentials } from '../auth.ts'
import { closeDb, getDb, schema } from '../db.ts'

// A disposable HOME and loopback-only servers keep real accounts unreachable.
assert.ok(process.env.HOME?.includes('zele-send-test-'))
const account = { email: 'sender@example.test', appId: 'send-test' }
const mail = { to: [{ email: 'recipient@example.test' }], subject: 'Test', body: 'Synthetic mail' }
const counts = { gmail: 0, smtp: 0, append: 0 }
const imapCommands: string[] = []
let mode = 'lost'
let expectedToken = 'synthetic-token'
await using cleanup = new AsyncDisposableStack()
cleanup.defer(closeDb)
const db = getDb()
db.insert(schema.account).values({
  ...account, accountType: 'google', accountStatus: 'active', capabilities: 'gmail',
  tokens: '{}', createdAt: new Date(), updatedAt: new Date(),
}).run()

const gmailServer = http.createServer(async (request, response) => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  const url = new URL(request.url!, 'http://localhost')
  response.setHeader('content-type', 'application/json')
  if (url.pathname.endsWith('/send')) {
    assert.equal(request.headers.authorization, `Bearer ${expectedToken}`)
    counts.gmail++
    if (mode === 'lost') {
      request.socket.destroy()
      return
    }
    if (['backend', 'backend403', 'rejected', 'rate'].includes(mode)) {
      const code = mode === 'backend' ? 503 : mode === 'backend403' ? 403 : mode === 'rate' ? 429 : 400
      response.writeHead(code).end(JSON.stringify({
        error: { code, message: mode, errors: [{ reason: mode.startsWith('backend') ? 'backendError' : 'rateLimitExceeded' }] },
      }))
      return
    }
    if (mode === 'cache') {
      db.$client.exec("CREATE TRIGGER fail_invalidation BEFORE UPDATE ON Thread BEGIN SELECT RAISE(FAIL, 'cache unavailable'); END")
    }
    response.end(JSON.stringify({ id: 'acknowledged', threadId: 'thread' }))
    return
  }
  if (url.pathname.endsWith('/modify')) {
    response.writeHead(403).end(JSON.stringify({ error: { code: 403, message: 'Mark read denied' } }))
    return
  }
  if (url.pathname.endsWith('/threads/thread')) {
    response.end(JSON.stringify({ id: 'thread', messages: [{
      id: 'incoming', threadId: 'thread', labelIds: ['INBOX', 'UNREAD'],
      payload: { headers: [
        { name: 'From', value: 'recipient@example.test' },
        { name: 'To', value: account.email },
        { name: 'Subject', value: 'Test' },
        { name: 'Message-ID', value: '<incoming@example.test>' },
      ] },
    }] }))
    return
  }
  response.writeHead(400).end('{}')
})
cleanup.defer(() => new Promise<void>((resolve) => {
  gmailServer.close(() => resolve())
  gmailServer.closeAllConnections()
}))
gmailServer.listen(0, '127.0.0.1')
await once(gmailServer, 'listening')
const gmailAddress = gmailServer.address() as net.AddressInfo
const auth = new OAuth2Client()
auth.setCredentials({ access_token: 'synthetic-token' })
auth.refreshHandler = async () => ({ access_token: 'refreshed-token', expiry_date: Date.now() + 3_600_000 })
auth.transporter.interceptors.request.add({
  resolved(options) {
    const url = new URL(options.url!)
    assert.equal(url.hostname, 'gmail.googleapis.com')
    options.url = new URL(url.pathname + url.search, `http://127.0.0.1:${gmailAddress.port}`)
    return options
  },
})
const gmail = new GmailClient({ auth, account })

console.log('Checking Gmail lost responses, backend errors, and confirmed rejections')
for (const operation of ['message', 'draft']) {
  for (const failure of ['lost', 'backend', 'backend403', 'rejected', 'rate']) {
    mode = failure
    const before = counts.gmail
    const result = operation === 'message'
      ? await gmail.sendMessage(mail)
      : await gmail.sendDraft({ draftId: 'draft' })
    assert.ok(result instanceof Error)
    assert.equal(counts.gmail - before, 1, 'An uncertain send must not be retried')
    const rejected = failure === 'rejected' || failure === 'rate'
    assert.equal(result.name, rejected ? 'ApiError' : 'SendUncertainError')
    if (!rejected) assert.match(result.message, /Do not resend/)
    assert.ok(result.cause)
  }
}
console.log('Refreshing an expired token before submitting once')
auth.setCredentials({ access_token: 'expired-token', expiry_date: 1 })
expectedToken = 'refreshed-token'
mode = 'accepted'
const beforeRefresh = counts.gmail
const refreshedSend = await gmail.sendMessage(mail)
assert.ok(!(refreshedSend instanceof Error))
assert.equal(refreshedSend.id, 'acknowledged')
assert.equal(counts.gmail - beforeRefresh, 1)
console.log('Checking acknowledged replies survive mark-read and cache failures')
assert.ok(!(await gmail.getThread({ threadId: 'thread' }) instanceof Error))
mode = 'cache'
const reply = await gmail.sendInThread({ threadId: 'thread', to: mail.to, body: mail.body })
assert.ok(!(reply instanceof Error))
assert.equal(reply.message.id, 'acknowledged')
assert.ok(reply.markReadError instanceof Error)
assert.equal(db.$client.prepare('SELECT count(*) AS count FROM Thread').get()!.count, 1)
db.$client.exec('DROP TRIGGER fail_invalidation')

console.log('Starting a local TLS SMTP server and a rejecting IMAP server')
const cert = path.join(process.env.HOME!, 'test-cert.pem')
const key = path.join(process.env.HOME!, 'test-key.pem')
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' })
const sockets = new Set<net.Socket>()
const smtpServer = tls.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (socket) => {
  sockets.add(socket)
  socket.on('close', () => sockets.delete(socket))
  socket.on('error', () => {})
  socket.write('220 localhost ESMTP\r\n')
  let buffer = ''
  let data = false
  socket.on('data', (chunk) => {
    buffer += chunk.toString()
    while (buffer.includes('\r\n')) {
      const end = buffer.indexOf('\r\n')
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      if (data) {
        if (line !== '.') continue
        data = false
        counts.smtp++
        if (mode === 'lost') socket.destroy()
        else if (mode === 'rejected') socket.write('550 message rejected\r\n')
        else {
          if (mode === 'credentials') db.$client.prepare('UPDATE Account SET tokens = ? WHERE email = ?').run('{', account.email)
          socket.write('250 queued\r\n')
        }
        continue
      }
      if (line.startsWith('EHLO')) socket.write('250-localhost\r\n250 AUTH PLAIN\r\n')
      else if (line.startsWith('AUTH')) socket.write('235 authenticated\r\n')
      else if (mode === 'partial' && line.includes('rejected@example.test')) socket.write('550 recipient rejected\r\n')
      else if (line === 'DATA') { data = true; socket.write('354 send mail\r\n') }
      else if (line === 'QUIT') socket.end('221 goodbye\r\n')
      else socket.write('250 OK\r\n')
    }
  })
})
const imapServer = net.createServer((socket) => {
  sockets.add(socket)
  socket.on('close', () => sockets.delete(socket))
  socket.on('error', () => {})
  socket.write('* PREAUTH [CAPABILITY IMAP4rev1] localhost\r\n')
  let buffer = ''
  let draftSelected = false
  socket.on('data', (chunk) => {
    buffer += chunk.toString()
    while (buffer.includes('\r\n')) {
      const end = buffer.indexOf('\r\n')
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      const [tag, command] = line.split(' ')
      imapCommands.push(line)
      if (command === 'CAPABILITY') socket.write('* CAPABILITY IMAP4rev1\r\n')
      if (command === 'LIST') socket.write('* LIST (\\Sent) "/" "Sent"\r\n')
      if (command === 'SELECT') {
        draftSelected = line.includes('Drafts')
        socket.write('* FLAGS (\\Seen \\Draft \\Deleted)\r\n* 1 EXISTS\r\n* OK [UIDVALIDITY 1] stable UIDs\r\n' +
          '* OK [PERMANENTFLAGS (\\Seen \\Draft \\Deleted \\*)] writable flags\r\n')
      }
      if (command === 'UID' && line.includes(' FETCH ')) {
        const raw = 'From: sender@example.test\r\nTo: recipient@example.test\r\nSubject: Test\r\n\r\nSynthetic mail'
        socket.write(`* 1 FETCH (UID 1 FLAGS (${draftSelected ? '\\Draft' : ''}) ENVELOPE (NIL "Test" ((NIL NIL "sender" "example.test")) NIL NIL ((NIL NIL "recipient" "example.test")) NIL NIL NIL "<draft@example.test>") ` +
          `BODY[] {${Buffer.byteLength(raw)}}\r\n${raw})\r\n`)
      }
      if (command === 'UID' && line.includes(' STORE ')) { socket.write(`${tag} NO Cannot change flags\r\n`); continue }
      if (command === 'APPEND') { counts.append++; socket.write(`${tag} NO Cannot save copy\r\n`); continue }
      if (command === 'LOGOUT') { socket.end(`* BYE logout\r\n${tag} OK done\r\n`); continue }
      socket.write(`${tag} OK ${command === 'SELECT' ? '[READ-WRITE] ' : ''}done\r\n`)
    }
  })
})
cleanup.defer(() => {
  for (const socket of sockets) socket.destroy()
  smtpServer.close()
  imapServer.close()
})
smtpServer.listen(0, '127.0.0.1')
imapServer.listen(0, '127.0.0.1')
await Promise.all([once(smtpServer, 'listening'), once(imapServer, 'listening')])
const credentials = {
  smtp: { host: '127.0.0.1', port: (smtpServer.address() as net.AddressInfo).port, tls: true, insecure: true, user: 'test', password: 'test' },
  imap: { host: '127.0.0.1', port: (imapServer.address() as net.AddressInfo).port, tls: false, user: 'test', password: 'test' },
}
db.$client.prepare('UPDATE Account SET tokens = ? WHERE email = ?').run(JSON.stringify(credentials), account.email)
const smtp = new ImapSmtpClient({
  account: { ...account, accountType: 'imap_smtp', capabilities: ['imap', 'smtp'] },
  loadCredentials: () => loadImapCredentials(account),
})
for (const failure of ['lost', 'rejected', 'accepted']) {
  mode = failure
  const before = counts.smtp
  const result = await smtp.sendMessage(mail)
  assert.equal(counts.smtp - before, 1)
  if (failure === 'accepted') {
    assert.ok(!(result instanceof Error), 'Sent-copy failure must not fail an accepted send')
    assert.equal(counts.append, 1)
    assert.match(result.warnings.join('\n'), /Sent copy failed. Do not resend/)
    continue
  }
  assert.ok(result instanceof Error)
  assert.equal(result.name, failure === 'rejected' ? 'ApiError' : 'SendUncertainError')
  assert.ok(result.cause)
}
mode = 'partial'
const partial = await smtp.sendMessage({ ...mail, to: [...mail.to, { email: 'rejected@example.test' }] })
assert.ok(!(partial instanceof Error), 'Partial acceptance must not invite a retry to all recipients')
assert.deepEqual(partial.accepted, ['recipient@example.test'])
assert.deepEqual(partial.rejected, ['rejected@example.test'])
assert.match(partial.warnings.join('\n'), /Do not resend to accepted recipients/)
const beforeReply = counts.smtp
const smtpReply = await smtp.sendInThread({ threadId: 'INBOX:1', to: mail.to, body: mail.body })
assert.ok(!(smtpReply instanceof Error), String(smtpReply))
assert.ok(smtpReply.markReadError instanceof Error, JSON.stringify(imapCommands))
assert.equal(counts.smtp - beforeReply, 1)
const beforeDraft = counts.smtp
const draft = await smtp.sendDraft({ draftId: 'Drafts:1' })
assert.ok(!(draft instanceof Error), 'Failed draft deletion must not fail an accepted send')
assert.match(draft.warnings.join('\n'), /could not be deleted. Do not send it again/)
assert.equal(counts.smtp - beforeDraft, 1)
mode = 'credentials'
assert.ok(!(await smtp.sendMessage(mail) instanceof Error), 'Credential reload errors after acceptance must not fail the send')
console.log('Send safety verified with local Gmail, SMTP, IMAP, and SQLite')

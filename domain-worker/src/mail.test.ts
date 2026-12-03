import { expect, test } from 'vitest'
import { headerAddresses, prepareOutgoing } from './mail.ts'

const encode = (text: string) => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

test('prepareOutgoing removes Bcc and headers Cloudflare refuses, keeps folded headers and the body', () => {
  const raw = [
    'From: Hello <hello@example.com>',
    'To: a@example.org',
    'Bcc: secret@example.org,',
    ' second@example.org',
    'User-Agent: Mozilla Thunderbird',
    'Subject: a folded',
    '\tsubject',
    'X-Mailer: Apple Mail',
    'Message-ID: <abc@example.com>',
    'Autocrypt: addr=hello@example.com',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Body line with Bcc: inside',
    '',
  ].join('\r\n')
  const outgoing = prepareOutgoing({ raw: encode(raw), domain: 'example.com' })
  expect({ messageId: outgoing.messageId, from: outgoing.from }).toEqual({ messageId: '<abc@example.com>', from: ['hello@example.com'] })
  expect('\n' + decode(outgoing.wire).replaceAll('\r\n', '\n')).toMatchInlineSnapshot(`
    "
    From: Hello <hello@example.com>
    To: a@example.org
    Subject: a folded
    	subject
    X-Mailer: Apple Mail
    Message-ID: <abc@example.com>
    Content-Type: text/plain; charset=utf-8

    Body line with Bcc: inside
    "
  `)
})

test('prepareOutgoing adds a Message-ID on the sending domain when the mail app sent none', () => {
  const outgoing = prepareOutgoing({ raw: encode('From: hello@example.com\nSubject: hi\n\nbody\n'), domain: 'example.com' })
  expect(outgoing.messageId).toMatch(/^<[0-9a-f-]{36}@example\.com>$/)
  expect(decode(outgoing.wire)).toBe(`Message-ID: ${outgoing.messageId}\r\nFrom: hello@example.com\nSubject: hi\n\nbody\n`)
})

test('From addresses: an address in a display name or comment does not count, every From field does', () => {
  expect([
    'hello@example.com',
    'Hello <Hello@Example.com>',
    '"hello@example.com" <boss@example.com>',
    'boss@example.com (hello@example.com)',
    'Hello <hello@example.com>, boss@example.com',
    '"a \\" <hello@example.com>" <boss@example.com>',
  ].map(headerAddresses)).toEqual([
    ['hello@example.com'],
    ['hello@example.com'],
    ['boss@example.com'],
    ['boss@example.com'],
    ['hello@example.com', 'boss@example.com'],
    ['boss@example.com'],
  ])
  const twoFroms = prepareOutgoing({ raw: encode('From: hello@example.com\r\nFrom: boss@example.com\r\n\r\nx'), domain: 'example.com' })
  expect(twoFroms.from).toEqual(['hello@example.com', 'boss@example.com'])
})

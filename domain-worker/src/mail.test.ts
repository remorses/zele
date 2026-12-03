import { expect, test } from 'vitest'
import { deliveryNotice, headerAddresses, prepareOutgoing } from './mail.ts'

const encode = (text: string) => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

function prepared(raw: string) {
  const outgoing = prepareOutgoing({ raw: encode(raw), domain: 'example.com' })
  if (outgoing instanceof Error) throw outgoing
  return outgoing
}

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
  const outgoing = prepared(raw)
  expect({ messageId: outgoing.messageId, from: outgoing.from, subject: outgoing.subject }).toEqual({ messageId: '<abc@example.com>', from: ['hello@example.com'], subject: 'a folded subject' })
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
  const outgoing = prepared('From: hello@example.com\r\nSubject: hi\r\n\r\nbody\nwith a bare LF, which is fine in a body\r\n')
  expect(outgoing.messageId).toMatch(/^<[0-9a-f-]{36}@example\.com>$/)
  expect(decode(outgoing.wire)).toBe(`Message-ID: ${outgoing.messageId}\r\nFrom: hello@example.com\r\nSubject: hi\r\n\r\nbody\nwith a bare LF, which is fine in a body\r\n`)
})

// Mail servers split such header lines in different ways, so a second From could hide from the sender check.
test('prepareOutgoing refuses header sections that parsers read differently', () => {
  const refused = [
    'From: hello@example.com\r\nSubject: hi\rFrom: ceo@example.com\r\n\r\nbody',
    'From: hello@example.com\r\nX-a\rFrom: ceo@example.com\r\n\r\nbody',
    'From: hello@example.com\nSubject: hi\n\nbody',
    'From: hello@example.com\r\nno colon here\r\n\r\nbody',
    'From: hello@example.com\r\nSübject: hi\r\n\r\nbody',
    ' leading fold\r\nFrom: hello@example.com\r\n\r\nbody',
  ].map((raw) => {
    const outgoing = prepareOutgoing({ raw: encode(raw), domain: 'example.com' })
    return outgoing instanceof Error ? outgoing.message : 'accepted'
  })
  expect(refused).toMatchInlineSnapshot(`
    [
      "The message has a CR that is not part of a line end.",
      "The message has a CR that is not part of a line end.",
      "The message has a line that ends with LF only. Lines must end with CRLF.",
      "The message has a header line without a valid field name.",
      "The message has a header line without a valid field name.",
      "The message has a header line without a valid field name.",
    ]
  `)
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
  expect(prepared('From: hello@example.com\r\nFrom: boss@example.com\r\n\r\nx').from).toEqual(['hello@example.com', 'boss@example.com'])
})

test('delivery notice names who got the mail and who did not', () => {
  const notice = deliveryNotice({
    address: 'hello@example.com',
    domain: 'example.com',
    subject: 'Lunch',
    messageId: '<abc@example.com>',
    accepted: ['a@example.org'],
    refused: [{ address: 'b@example.org', reason: 'E_RECIPIENT_PLAN_RESTRICTED: not a verified address' }],
    unknown: ['c@example.org'],
    now: new Date('2026-12-03T10:00:00Z'),
  })
  expect(notice.headers.subject).toBe('Not delivered to everyone: Lunch')
  expect('\n' + decode(notice.raw).replaceAll('\r\n', '\n').replace(/<notice-[0-9a-f-]+@/, '<notice-ID@')).toMatchInlineSnapshot(`
    "
    From: Mail Delivery <mailer-daemon@example.com>
    To: hello@example.com
    Subject: Not delivered to everyone: Lunch
    Date: Thu, 03 Dec 2026 10:00:00 +0000
    Message-Id: <notice-ID@example.com>
    In-Reply-To: <abc@example.com>
    References: <abc@example.com>
    Auto-Submitted: auto-replied
    Mime-Version: 1.0
    Content-Type: text/plain; charset=utf-8
    Content-Transfer-Encoding: 8bit

    Your message "Lunch" did not reach every recipient.

    Sent to: a@example.org

    NOT sent to:
      b@example.org: E_RECIPIENT_PLAN_RESTRICTED: not a verified address

    Result unknown (the mail may or may not have arrived):
      c@example.org

    The message is not sent again to these addresses. To try again, write a new message to them.
    This notice was created by your zele-domain-mail Worker.
    "
  `)
})

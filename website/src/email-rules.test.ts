import { describe, expect, test } from 'vitest'
import { canonicalGmail, checkNewInboxName, parseInboxName, parseQuery, recipientInboxName } from './email-rules.ts'

describe('canonicalGmail', () => {
  test('maps every variant of one mailbox to one owner, rejects non-gmail', () => {
    const inputs = [
      'Tommy.De.Rossi@gmail.com',
      't.o.m.m.y.d.e.r.o.s.s.i+zele@googlemail.com',
      ' TOMMYDEROSSI+a+b@GMAIL.COM ',
      'tommy@company.com',
      'tommy@outlook.com',
      'abc@gmail.com',
      'no-at-sign',
    ]
    expect(inputs.map((i) => String(canonicalGmail(i)))).toMatchInlineSnapshot(`
      [
        "tommyderossi@gmail.com",
        "tommyderossi@gmail.com",
        "tommyderossi@gmail.com",
        "Error: Only @gmail.com addresses can own zele.sh inboxes, got tommy@company.com",
        "Error: Only @gmail.com addresses can own zele.sh inboxes, got tommy@outlook.com",
        "Error: Invalid Gmail address: abc@gmail.com",
        "Error: Invalid email: no-at-sign",
      ]
    `)
  })
})

describe('parseInboxName', () => {
  test('validates names and strips the domain', () => {
    const inputs = ['Tommy', 'tommy@zele.sh', 'a.b-c_d', 'ab', '.tommy', 'tommy.', 'to..mmy', 'tommy@other.com']
    expect(inputs.map((i) => String(parseInboxName(i)))).toMatchInlineSnapshot(`
      [
        "tommy",
        "tommy",
        "a.b-c_d",
        "ab",
        "Error: Inbox names are 3-31 chars of a-z 0-9 . _ - and start with a letter or digit",
        "Error: Inbox names cannot end with . _ - or repeat them",
        "Error: Inbox names cannot end with . _ - or repeat them",
        "Error: Inbox names are 3-31 chars of a-z 0-9 . _ - and start with a letter or digit",
      ]
    `)
  })
})

describe('checkNewInboxName', () => {
  test('role names are blocked for everyone, owner names and short names only for the reserved owner', () => {
    const names = ['postmaster', 'tommy', 'hi', 'x', 'kimaki', 'agent007']
    const owners = ['daertommy@gmail.com', 'someone123@gmail.com']
    const rows = owners.flatMap((owner) =>
      names.map((name) => `${owner} ${name}: ${checkNewInboxName({ name, owner })?.message ?? 'ok'}`),
    )
    expect(rows).toMatchInlineSnapshot(`
      [
        "daertommy@gmail.com postmaster: postmaster@zele.sh is reserved",
        "daertommy@gmail.com tommy: ok",
        "daertommy@gmail.com hi: ok",
        "daertommy@gmail.com x: ok",
        "daertommy@gmail.com kimaki: ok",
        "daertommy@gmail.com agent007: ok",
        "someone123@gmail.com postmaster: postmaster@zele.sh is reserved",
        "someone123@gmail.com tommy: tommy@zele.sh is reserved",
        "someone123@gmail.com hi: Inbox names are 3-31 chars of a-z 0-9 . _ - and start with a letter or digit",
        "someone123@gmail.com x: Inbox names are 3-31 chars of a-z 0-9 . _ - and start with a letter or digit",
        "someone123@gmail.com kimaki: kimaki@zele.sh is reserved",
        "someone123@gmail.com agent007: ok",
      ]
    `)
  })
})

test('recipientInboxName strips +tag and ignores other domains', () => {
  expect(['Tommy+news@zele.sh', 'tommy@zele.sh', 'tommy@zele.shop'].map(recipientInboxName)).toMatchInlineSnapshot(`
    [
      "tommy",
      "tommy",
      null,
    ]
  `)
})

test('parseQuery supports from/to/subject/is:unread and quoted values', () => {
  expect(parseQuery('from:alice subject:"weekly report" is:unread invoice is:starred')).toMatchInlineSnapshot(`
    [
      {
        "field": "from",
        "value": "alice",
      },
      {
        "field": "subject",
        "value": "weekly report",
      },
      {
        "field": "unread",
        "value": "",
      },
      {
        "field": "text",
        "value": "invoice",
      },
    ]
  `)
})

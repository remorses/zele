import { describe, expect, test } from 'vitest'
import { applyFlags, discoveredFlags, normalizeFlag, planSync } from './mailbox-index.ts'

const listed = (stamp: string) => ({ stamp, key: `d/m/inbox/${stamp}.x`, size: 10 })

describe('planSync', () => {
  test('adds unknown messages oldest first and removes missing ones only on a full listing', () => {
    // Stamps count down: 0003 is older than 0001.
    const input = {
      listed: [listed('0001-aa'), listed('0002-aa'), listed('0003-aa')],
      known: [
        { uid: 1, stamp: '0003-aa', modseq: 1 },
        { uid: 2, stamp: '0009-aa', modseq: 1 },
      ],
      expungedSince: new Set<string>(),
      listedAt: 5,
    }
    expect(planSync({ ...input, full: false })).toMatchInlineSnapshot(`
      {
        "add": [
          {
            "key": "d/m/inbox/0002-aa.x",
            "size": 10,
            "stamp": "0002-aa",
          },
          {
            "key": "d/m/inbox/0001-aa.x",
            "size": 10,
            "stamp": "0001-aa",
          },
        ],
        "remove": [],
      }
    `)
    expect(planSync({ ...input, full: true }).remove).toEqual([2])
  })

  test('keeps rows and skips keys that changed while the listing ran', () => {
    const plan = planSync({
      listed: [listed('0001-aa')],
      // uid 7 was appended after the listing started (modseq 6 > 5), so its key is not listed yet.
      known: [{ uid: 7, stamp: '0000-bb', modseq: 6 }],
      // 0001-aa was expunged after the listing started; the listing still shows its key.
      expungedSince: new Set(['0001-aa']),
      listedAt: 5,
      full: true,
    })
    expect(plan).toEqual({ add: [], remove: [] })
  })
})

test('flags: normalize, store, and defaults for discovered mail', () => {
  expect(normalizeFlag('\\SEEN')).toBe('\\Seen')
  expect(normalizeFlag('\\Recent')).toBe(null)
  expect(normalizeFlag('$Forwarded')).toBe('$Forwarded')
  expect(normalizeFlag('bad flag')).toBe(null)
  expect(applyFlags({ current: ['\\Seen'], mode: 'add', flags: ['\\flagged', '\\Recent'] })).toEqual(['\\Flagged', '\\Seen'])
  expect(applyFlags({ current: ['\\Flagged', '\\Seen'], mode: 'remove', flags: ['\\Seen'] })).toEqual(['\\Flagged'])
  expect(applyFlags({ current: ['\\Seen'], mode: 'replace', flags: ['$Junk'] })).toEqual(['$Junk'])
  expect(discoveredFlags({ folder: 'inbox', firstSync: true })).toEqual(['\\Seen'])
  expect(discoveredFlags({ folder: 'inbox', firstSync: false })).toEqual([])
  expect(discoveredFlags({ folder: 'drafts', firstSync: false })).toEqual(['\\Draft', '\\Seen'])
})

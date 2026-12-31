// Runs test-fixtures/mail-events.ts in a child with a disposable HOME: the fixture writes
// accounts to the zele database, and getDb() reads the HOME of the process.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { expect, test } from 'vitest'

const FIXTURE_TIMEOUT_MS = 60_000

test('mail watch and MCP mail.received replay, batch and fail like documented', { timeout: FIXTURE_TIMEOUT_MS }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zele-events-test-'))
  await using cleanup = new AsyncDisposableStack()
  cleanup.defer(() => fs.rmSync(home, { recursive: true, force: true }))
  const result = await promisify(execFile)('bun', ['src/test-fixtures/mail-events.ts'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...process.env, HOME: home },
    signal: AbortSignal.timeout(FIXTURE_TIMEOUT_MS),
  })
  expect(result.stdout).toContain('Mail events verified')
})

// Worker tests in workerd (real Miniflare D1, ratelimits, send_email) without loading Holocron's Vite entry.
import fs from 'node:fs'
import path from 'node:path'
import { cloudflareTest } from '@cloudflare/vitest-pool-workers'
import { unstable_splitSqlQuery } from 'wrangler'
import { defineConfig } from 'vitest/config'

function readNestedD1Migrations(migrationsDir: string) {
  const dirs = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  return dirs.flatMap((dir) => {
    const file = path.join(migrationsDir, dir, 'migration.sql')
    if (!fs.existsSync(file)) return []
    return [{ name: `${dir}/migration.sql`, queries: unstable_splitSqlQuery(fs.readFileSync(file, 'utf8')) }]
  })
}

const migrations = readNestedD1Migrations(path.join(import.meta.dirname, 'drizzle'))

export default defineConfig({
  plugins: [
    cloudflareTest({
      miniflare: {
        // Newest date supported by @cloudflare/vitest-pool-workers@0.22.0's bundled workerd (wrangler.jsonc uses 2026-09-01).
        compatibilityDate: '2026-08-22',
        compatibilityFlags: ['nodejs_compat'],
        d1Databases: ['DB'],
        ratelimits: {
          OTP_EMAIL_LIMITER: { namespace_id: '2001', simple: { limit: 100, period: 60 } },
          OTP_IP_LIMITER: { namespace_id: '2002', simple: { limit: 100, period: 60 } },
        },
        email: {
          send_email: [{ name: 'EMAIL', allowed_sender_addresses: ['noreply@zele.sh'] }],
        },
        bindings: {
          BETTER_AUTH_URL: 'https://zele.sh',
          BETTER_AUTH_SECRET: 'test-secret-must-be-at-least-32-chars-long',
          TEST_MIGRATIONS: migrations,
        },
      },
    }),
  ],
  test: { include: ['src/**/*.test.ts'] },
})

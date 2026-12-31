// Integration tests for native D1 (drizzle-orm/d1) and Better Auth (@better-auth/drizzle-adapter/relations-v2)
// running inside real workerd + Miniflare D1 with the project's actual SQL migrations.

import { env } from 'cloudflare:workers'
import { betterAuth } from 'better-auth/minimal'
import { drizzleAdapter } from '@better-auth/drizzle-adapter/relations-v2'
import * as orm from 'drizzle-orm'
import { beforeAll, describe, expect, test } from 'vitest'
import { getAuth, getDb, getSession, schema } from './db.ts'

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS?: Array<{ name: string; queries: string[] }>
    }
  }
}

beforeAll(async () => {
  for (const migration of env.TEST_MIGRATIONS ?? []) {
    if (migration.queries.length === 0) continue
    await env.DB.batch(migration.queries.map((sql) => env.DB.prepare(sql)))
  }
})

describe('native D1 client (getDb)', () => {
  test('batch() handles missing and populated findFirst() rows, nested relations, and Date values', async () => {
    const db = getDb()

    // Both queries return no rows — previously crashed on drizzle-orm/d1 (#2721).
    const [missingUser, missingInbox] = await db.batch([
      db.query.user.findFirst({ where: { id: 'does-not-exist' } }),
      db.query.inbox.findFirst({ where: { address: 'does-not-exist' } }),
    ])
    expect(missingUser).toBeUndefined()
    expect(missingInbox).toBeUndefined()

    const now = new Date('2026-12-24T12:00:00.000Z')
    const [insertedUser] = await db
      .insert(schema.user)
      .values({
        id: 'user-batch-1',
        name: 'Ada',
        email: 'adabatch@gmail.com',
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
    expect(insertedUser?.createdAt).toBeInstanceOf(Date)
    expect(insertedUser?.createdAt.toISOString()).toBe(now.toISOString())

    await db.insert(schema.inbox).values({
      address: 'adabox',
      userId: 'user-batch-1',
      status: 'active',
      createdAt: now,
    })

    // Mixed batch: populated findFirst with relation, missing findFirst, and findMany.
    const [foundUser, stillMissing, foundInboxes] = await db.batch([
      db.query.user.findFirst({
        where: { id: 'user-batch-1' },
        with: { inboxes: true },
      }),
      db.query.user.findFirst({ where: { id: 'still-missing' } }),
      db.query.inbox.findMany({ where: { userId: 'user-batch-1' } }),
    ])

    expect(stillMissing).toBeUndefined()
    expect(foundUser?.email).toBe('adabatch@gmail.com')
    expect(foundUser?.createdAt).toBeInstanceOf(Date)
    expect(foundUser?.inboxes).toHaveLength(1)
    expect(foundUser?.inboxes[0]?.address).toBe('adabox')
    expect(foundUser?.inboxes[0]?.createdAt).toBeInstanceOf(Date)
    expect(foundInboxes).toHaveLength(1)
    expect(foundInboxes[0]?.createdAt).toBeInstanceOf(Date)
  })

  test('writes preserve D1 meta.changes for single and batched operations', async () => {
    const db = getDb()
    const now = new Date('2026-12-24T13:00:00.000Z')

    const insertUserRes = await db.insert(schema.user).values({
      id: 'user-changes-1',
      name: 'Grace',
      email: 'gracechanges@gmail.com',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    expect(insertUserRes.meta.changes).toBe(1)

    const insertInboxesRes = await db.insert(schema.inbox).values([
      { address: 'grace1', userId: 'user-changes-1', status: 'active', createdAt: now },
      { address: 'grace2', userId: 'user-changes-1', status: 'active', createdAt: now },
    ])
    expect(insertInboxesRes.meta.changes).toBe(2)

    const updateTwoRes = await db
      .update(schema.inbox)
      .set({ status: 'deleted', deletedAt: now })
      .where(orm.eq(schema.inbox.userId, 'user-changes-1'))
    expect(updateTwoRes.meta.changes).toBe(2)

    const updateZeroRes = await db
      .update(schema.inbox)
      .set({ status: 'active' })
      .where(orm.eq(schema.inbox.userId, 'no-such-user'))
    expect(updateZeroRes.meta.changes).toBe(0)

    const [batchUpdateRes, batchDeleteRes] = await db.batch([
      db.update(schema.user).set({ name: 'Grace Hopper' }).where(orm.eq(schema.user.id, 'user-changes-1')),
      db.delete(schema.inbox).where(orm.eq(schema.inbox.userId, 'user-changes-1')),
    ])
    expect(batchUpdateRes.meta.changes).toBe(1)
    expect(batchDeleteRes.meta.changes).toBe(2)
  })
})

describe('Better Auth with @better-auth/drizzle-adapter/relations-v2 on native D1', () => {
  test('adapter updateMany and deleteMany report real affected row counts and support null filters', async () => {
    const auth = getAuth()
    const ctx = await auth.$context
    const now = new Date()

    const createdUser = await ctx.adapter.create<typeof schema.user.$inferSelect>({
      model: 'user',
      data: {
        name: 'Linus',
        email: 'linusadapter@gmail.com',
        emailVerified: false,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    })

    const nullImageMatch = await ctx.adapter.findOne<{ id: string; image: string | null }>({
      model: 'user',
      where: [
        { field: 'id', value: createdUser.id },
        { field: 'image', value: null },
      ],
    })
    expect(nullImageMatch?.id).toBe(createdUser.id)

    await ctx.adapter.create({
      model: 'verification',
      data: {
        identifier: 'batch-count@gmail.com',
        value: '111111',
        expiresAt: new Date(Date.now() + 60_000),
        createdAt: now,
        updatedAt: now,
      },
    })
    await ctx.adapter.create({
      model: 'verification',
      data: {
        identifier: 'batch-count@gmail.com',
        value: '222222',
        expiresAt: new Date(Date.now() + 60_000),
        createdAt: now,
        updatedAt: now,
      },
    })

    const updatedCount = await ctx.adapter.updateMany({
      model: 'verification',
      where: [{ field: 'identifier', value: 'batch-count@gmail.com' }],
      update: { value: '999999' },
    })
    expect(updatedCount).toBe(2)

    const deletedCount = await ctx.adapter.deleteMany({
      model: 'verification',
      where: [{ field: 'identifier', value: 'batch-count@gmail.com' }],
    })
    expect(deletedCount).toBe(2)

    const zeroDeleted = await ctx.adapter.deleteMany({
      model: 'verification',
      where: [{ field: 'identifier', value: 'batch-count@gmail.com' }],
    })
    expect(zeroDeleted).toBe(0)
  })

  test('email OTP sign-in, bearer session join, cookie cache, sign-out, and user cascade delete', async () => {
    const auth = getAuth()
    const db = getDb()
    const email = 'alice.tester+zele@gmail.com'
    const canonical = 'alicetester@gmail.com'

    // 1. Send sign-in OTP via HTTP handler (exercises canonicalGmail + rate limiter hook + verification insert).
    const sendRes = await auth.handler(
      new Request('https://zele.sh/api/auth/email-otp/send-verification-otp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://zele.sh',
          'cf-connecting-ip': '203.0.113.10',
        },
        body: JSON.stringify({ email, type: 'sign-in' }),
      }),
    )
    expect(sendRes.status).toBe(200)

    const verification = await db.query.verification.findFirst({
      where: { identifier: `sign-in-otp-${canonical}` },
    })
    expect(verification).toBeDefined()
    expect(verification?.expiresAt).toBeInstanceOf(Date)
    const otp = verification!.value.split(':')[0]!
    expect(otp).toMatch(/^\d{6}$/)

    // 2. Sign in with the OTP (creates user + session, consumes verification, returns bearer token + cookies).
    const signInRes = await auth.handler(
      new Request('https://zele.sh/api/auth/sign-in/email-otp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://zele.sh',
        },
        body: JSON.stringify({ email, otp }),
      }),
    )
    expect(signInRes.status).toBe(200)
    const bearerToken = signInRes.headers.get('set-auth-token')
    expect(bearerToken).toBeTruthy()
    const setCookies = signInRes.headers.getSetCookie()
    expect(setCookies.length).toBeGreaterThan(0)
    const cookieHeader = setCookies.map((c) => c.split(';')[0]).join('; ')

    // 3. Bearer session lookup returns user and session with Date timestamps.
    const bearerSession = await getSession(
      new Request('https://zele.sh/api/v1/inboxes', {
        headers: { authorization: `Bearer ${bearerToken}` },
      }),
    )
    expect(bearerSession?.user.email).toBe(canonical)
    expect(bearerSession?.user.emailVerified).toBe(true)
    expect(bearerSession?.user.createdAt).toBeInstanceOf(Date)
    expect(bearerSession?.session.expiresAt).toBeInstanceOf(Date)

    // Explicitly exercise @better-auth/drizzle-adapter/relations-v2's native single-query join path.
    let preparedCount = 0
    const countingD1 = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (query: string) => {
            preparedCount += 1
            return target.prepare(query)
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const joinsAuth = betterAuth({
      baseURL: env.BETTER_AUTH_URL,
      secret: env.BETTER_AUTH_SECRET,
      database: drizzleAdapter(getDb(countingD1), { provider: 'sqlite', schema }),
      advanced: { database: { joins: true } },
    })
    const joinsCtx = await joinsAuth.$context
    const joinedSession = await joinsCtx.adapter.findOne<
      typeof schema.session.$inferSelect & { user?: typeof schema.user.$inferSelect }
    >({
      model: 'session',
      where: [{ field: 'token', value: bearerSession!.session.token }],
      join: { user: true },
    })
    expect(preparedCount).toBe(1)
    expect(joinedSession?.user?.id).toBe(bearerSession?.user.id)
    expect(joinedSession?.user?.createdAt).toBeInstanceOf(Date)

    // 4. Cookie session lookup proves a real cookieCache hit with validated Date fields.
    expect(setCookies.some((c) => c.includes('session_data='))).toBe(true)
    const originalName = bearerSession!.user.name
    await db.update(schema.user).set({ name: 'Updated In DB' }).where(orm.eq(schema.user.id, bearerSession!.user.id))

    const cookieSession = await getSession(
      new Request('https://zele.sh/api/v1/inboxes', {
        headers: { cookie: cookieHeader },
      }),
    )
    expect(cookieSession?.user.id).toBe(bearerSession?.user.id)
    expect(cookieSession?.user.name).toBe(originalName)
    expect(cookieSession?.user.createdAt).toBeInstanceOf(Date)
    expect(cookieSession?.session.expiresAt).toBeInstanceOf(Date)

    const freshBearerSession = await getSession(
      new Request('https://zele.sh/api/v1/inboxes', {
        headers: { authorization: `Bearer ${bearerToken}` },
      }),
    )
    expect(freshBearerSession?.user.name).toBe('Updated In DB')

    // 5. Sign out revokes the session cleanly.
    const signOutRes = await auth.handler(
      new Request('https://zele.sh/api/auth/sign-out', {
        method: 'POST',
        headers: {
          origin: 'https://zele.sh',
          authorization: `Bearer ${bearerToken}`,
        },
      }),
    )
    expect(signOutRes.status).toBe(200)
    expect(
      await getSession(
        new Request('https://zele.sh/api/v1/inboxes', {
          headers: { authorization: `Bearer ${bearerToken}` },
        }),
      ),
    ).toBeNull()

    // 6. Deleting the user cascades to sessions and inboxes in D1 (1 user + 1 session + 1 inbox = 3 rows).
    const userId = bearerSession!.user.id
    await db.insert(schema.session).values({
      userId,
      token: 'cascade-check-token',
      expiresAt: new Date(Date.now() + 60_000),
    })
    await db.insert(schema.inbox).values({
      address: 'alicebox',
      userId,
      status: 'active',
    })
    const deleteUserRes = await db.delete(schema.user).where(orm.eq(schema.user.id, userId))
    expect(deleteUserRes.meta.changes).toBe(3)

    const [remainingSessions, remainingInboxes] = await db.batch([
      db.query.session.findMany({ where: { userId } }),
      db.query.inbox.findMany({ where: { userId } }),
    ])
    expect(remainingSessions).toEqual([])
    expect(remainingInboxes).toEqual([])
  })
})

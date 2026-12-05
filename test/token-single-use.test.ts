/**
 * Codes and refresh tokens are single-use under concurrency, against a real
 * Postgres. A mocked store cannot show this: the guarantee lives in the
 * conditional UPDATE, so two requests have to actually race for the same row.
 *
 * Each run uses its own client_id and deletes its rows afterwards. Like the
 * other database suites it refuses any database that is not local with "test"
 * in its name.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'

const TEST_URL = process.env.TEST_DATABASE_URL

function assertSafeTestDatabase(raw: string) {
  const u = new URL(raw)
  const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname)
  if (!local || !u.pathname.toLowerCase().includes('test')) {
    throw new Error(
      `Refusing to run: TEST_DATABASE_URL must be a local database with "test" in its name (got ${u.hostname}${u.pathname}).`,
    )
  }
}

describe('single-use codes and refresh tokens', { skip: TEST_URL ? false : 'TEST_DATABASE_URL is not set' }, async () => {
  if (!TEST_URL) return
  assertSafeTestDatabase(TEST_URL)

  process.env.NODE_ENV = 'test'
  delete process.env.DATABASE_PUBLIC_URL
  process.env.DATABASE_URL = TEST_URL
  process.env.PUBLIC_URL = 'https://grimalkin.example'
  process.env.ALLOWED_SUBJECT = 'test-owner'
  process.env.GOOGLE_CLIENT_ID = 'test-client'
  process.env.GOOGLE_CLIENT_SECRET = 'test-secret'
  process.env.AUTH_SECRET = 'test-only-secret-not-a-production-credential'

  const { oauth } = await import('../src/mcp/oauth.ts')
  const { issueRefreshToken, REUSE_GRACE_MS } = await import('../src/mcp/tokens.ts')
  const { db, pool, oauthCodes, oauthRefreshTokens } = await import('../src/store/index.ts')
  const { and, eq, isNull } = await import('drizzle-orm')

  const clientId = `https://client.example/${randomUUID()}.json`
  const callback = 'https://claude.ai/api/mcp/auth_callback'
  const sha = (s: string) => createHash('sha256').update(s).digest('hex')

  after(async () => {
    await db.delete(oauthRefreshTokens).where(eq(oauthRefreshTokens.clientId, clientId))
    await db.delete(oauthCodes).where(eq(oauthCodes.clientId, clientId))
    await pool.end()
  })

  const token = (body: Record<string, string>) =>
    oauth.request('/token', { method: 'POST', body: new URLSearchParams({ client_id: clientId, ...body }) })
  const refresh = (refresh_token: string) => token({ grant_type: 'refresh_token', refresh_token })
  const live = () => db.select().from(oauthRefreshTokens)
    .where(and(eq(oauthRefreshTokens.clientId, clientId), isNull(oauthRefreshTokens.replacedAt)))
  // Open the pool's connections up front, so the racing requests reach the
  // database together rather than staggered by connection setup.
  await Promise.all(Array.from({ length: 5 }, () => pool.query('select pg_sleep(0.05)')))

  test('two concurrent exchanges of one code: exactly one gets tokens', async () => {
    const verifier = 'test-verifier-that-is-not-a-production-secret'
    const code = randomUUID()
    await db.insert(oauthCodes).values({
      code, clientId, redirectUri: callback, scope: 'context:read context:write', subject: 'test-owner',
      codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
      expiresAt: new Date(Date.now() + 60_000),
    })
    const results = await Promise.all(Array.from({ length: 5 }, () =>
      token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: callback })))
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 400, 400, 400, 400])
    for (const r of results.filter((r) => r.status === 400)) assert.equal((await r.json()).error, 'invalid_grant')
  })

  test('two concurrent refreshes of one token: exactly one gets a successor', async () => {
    const before = (await live()).length
    const presented = await issueRefreshToken({ subject: 'test-owner', clientId, scope: 'context:read' })
    const results = await Promise.all(Array.from({ length: 5 }, () => refresh(presented)))
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 400, 400, 400, 400])
    // The presented token is spent and exactly one successor was issued.
    assert.equal((await live()).length, before + 1)
  })

  test('a scope request the token cannot satisfy does not spend it', async () => {
    const presented = await issueRefreshToken({ subject: 'test-owner', clientId, scope: 'context:read' })
    const upgrade = await token({ grant_type: 'refresh_token', refresh_token: presented, scope: 'context:read context:write' })
    assert.equal((await upgrade.json()).error, 'invalid_grant')
    assert.equal((await refresh(presented)).status, 200)
  })

  test('replaying a token replaced long ago revokes every live token for the client; a quick retry does not', async () => {
    const first = await issueRefreshToken({ subject: 'test-owner', clientId, scope: 'context:read' })
    const rotated = await refresh(first)
    assert.equal(rotated.status, 200)
    const successor = (await rotated.json()).refresh_token as string
    await issueRefreshToken({ subject: 'test-owner', clientId, scope: 'context:read' })
    const liveBefore = (await live()).length
    assert.ok(liveBefore >= 2)

    // Replayed straight away: a client retry. Nothing else is touched.
    assert.equal((await refresh(first)).status, 400)
    assert.equal((await live()).length, liveBefore)

    // Replayed after the grace window: someone else holds a copy.
    await db.update(oauthRefreshTokens)
      .set({ replacedAt: new Date(Date.now() - REUSE_GRACE_MS - 5_000) })
      .where(eq(oauthRefreshTokens.tokenHash, sha(first)))
    const originalWarn = console.warn
    const warnings: string[] = []
    console.warn = (msg: string) => { warnings.push(msg) }
    try {
      assert.equal((await refresh(first)).status, 400)
    } finally { console.warn = originalWarn }
    assert.equal((await live()).length, 0)
    assert.match(warnings.join('\n'), new RegExp(`reuse for client ${clientId}: revoked ${liveBefore}`))
    // The legitimate successor is dead too, so its holder must sign in again.
    assert.equal((await refresh(successor)).status, 400)
  })
})

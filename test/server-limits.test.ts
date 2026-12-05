/**
 * The MCP service's own routes: /mcp has its own body limit (the OAuth routes'
 * 64 KB cap used to reach it through the '/' mount), and /healthz reports a
 * database it cannot read as unhealthy. No database or network: the store
 * points at a closed port, and the one database read is stubbed where needed.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'

process.env.PUBLIC_URL = 'https://grimalkin.example'
process.env.ALLOWED_SUBJECT = 'test-owner'
process.env.GOOGLE_CLIENT_ID = 'test-client'
process.env.GOOGLE_CLIENT_SECRET = 'test-secret'
process.env.AUTH_SECRET = 'test-only-secret-not-a-production-credential'
process.env.DATABASE_URL = 'postgres://fixture:fixture@127.0.0.1:1/grimalkin_test'
process.env.PORT = '0'
delete process.env.DATABASE_PUBLIC_URL
const { app, listener, MCP_MAX_BODY } = await import('../src/mcp/server.ts')
const { issueAccessToken } = await import('../src/mcp/tokens.ts')
const { db, pool } = await import('../src/store/index.ts')
after(async () => { listener.close(); await pool.end() })

const { token } = await issueAccessToken({ subject: 'test-owner', clientId: 'https://client.example/c.json', scope: 'context:read' })
const toolsList = (padding: number) => JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { pad: 'x'.repeat(padding) } },
})
const mcp = (body: string | ReadableStream, auth = true) => app.request('/mcp', {
  method: 'POST',
  body,
  headers: {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(auth && { authorization: `Bearer ${token}` }),
    ...(typeof body === 'string' && { 'content-length': String(Buffer.byteLength(body)) }),
  },
  // Needed by undici for a streamed request body.
  ...(typeof body !== 'string' && { duplex: 'half' }),
} as RequestInit)

test('a 200 KB tool call reaches /mcp; the OAuth routes keep their 64 KB cap', async () => {
  const res = await mcp(toolsList(200 * 1024))
  assert.notEqual(res.status, 413)
  assert.equal(res.status, 200)
  assert.match(await res.text(), /how_i_work/)

  const big = new URLSearchParams({ grant_type: 'refresh_token', client_id: 'x', refresh_token: 'x'.repeat(200 * 1024) })
  assert.equal((await app.request('/token', { method: 'POST', body: big })).status, 413)
})

test('/mcp refuses a body over its own limit, declared or streamed, but only after the bearer check', async () => {
  assert.equal((await mcp(toolsList(MCP_MAX_BODY + 1))).status, 413)
  const chunks = [new TextEncoder().encode(toolsList(MCP_MAX_BODY + 1))]
  const stream = new ReadableStream({ pull(c) { const next = chunks.shift(); next ? c.enqueue(next) : c.close() } })
  assert.equal((await mcp(stream)).status, 413)
  // No token: the sign-in challenge, not a size error.
  assert.equal((await mcp(toolsList(MCP_MAX_BODY + 1), false)).status, 401)
})

test('/healthz is 503 with ok:false while the database cannot be read, and recovers on the next poll', async (t) => {
  const down = await app.request('/healthz')
  assert.equal(down.status, 503)
  assert.deepEqual(
    (({ ok, migrations }) => ({ ok, migrations }))(await down.json()),
    { ok: false, migrations: 'unknown' },
  )
  // Every migration in the journal is older than this.
  t.mock.method(db, 'execute', async () => ({ rows: [{ latest: String(Number.MAX_SAFE_INTEGER) }] }) as any)
  const up = await app.request('/healthz')
  assert.equal(up.status, 200)
  assert.deepEqual(
    (({ ok, migrations }) => ({ ok, migrations }))(await up.json()),
    { ok: true, migrations: 'current' },
  )
})

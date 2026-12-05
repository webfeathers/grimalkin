/**
 * A meeting deleted in Google must stop being reported as upcoming.
 *
 * It did not. Google reports an outright deletion as a tombstone carrying an id
 * and a status and nothing else, the connector needs a start time to build an
 * episode, and so the tombstone was dropped — leaving the last good version of
 * the event in the table with its original future start. `upcoming` and `brief`
 * select on source and `occurred_at` alone, so a cancelled meeting went on
 * showing indefinitely.
 *
 * Two halves, tested apart: the connector turning a tombstone into a
 * cancellation (fixtures, no database), and the store and the reads honouring
 * it (synthetic rows in the test database).
 */
import { after, describe, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const url = process.env.TEST_DATABASE_URL

// The connector imports the store, which builds a pg Pool at module load. It
// never queries in the connector half, but the URL still has to parse.
process.env.NODE_ENV = 'test'
delete process.env.DATABASE_PUBLIC_URL
process.env.DATABASE_URL = url ?? 'postgres://fixture:fixture@127.0.0.1:1/grimalkin_test'
process.env.GOOGLE_CLIENT_ID = 'fixture-client'
process.env.GOOGLE_CLIENT_SECRET = 'fixture-secret'
process.env.GOOGLE_REFRESH_TOKEN_WORK = 'fixture-refresh-token'

const CAL = 'primary@example.test'
const json = (doc: unknown) =>
  new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/json' } })

describe('the calendar connector reports deletions', async () => {
  const { googleCalendar } = await import('../src/ingest/google-calendar.ts')

  test('a tombstone becomes a cancellation instead of being dropped', async (t: TestContext) => {
    const soon = new Date(Date.now() + 3 * 3_600_000).toISOString()
    t.mock.method(globalThis, 'fetch', async (input: URL | string | Request) => {
      const u = input instanceof Request ? input.url : String(input)
      if (u.startsWith('https://oauth2.googleapis.com/token')) {
        return json({ access_token: 'fixture-access' })
      }
      if (u.startsWith('https://www.googleapis.com/calendar/v3/users/me/calendarList')) {
        return json({ items: [{ id: CAL, primary: true, summary: 'Work' }] })
      }
      if (u.includes('/calendar/v3/calendars/')) {
        // Incremental mode asks for showDeleted; that is the only way the
        // tombstone below ever reaches us.
        assert.match(u, /showDeleted=true/)
        return json({
          items: [
            { id: 'live-1', status: 'confirmed', summary: 'Standup', start: { dateTime: soon } },
            // Deleted outright: id and status, no start of any kind.
            { id: 'gone-1', status: 'cancelled' },
            // A cancelled instance that still carries its start.
            { id: 'gone-2', status: 'cancelled', summary: 'Renewal review', start: { dateTime: soon } },
          ],
        })
      }
      throw new Error(`unexpected fetch: ${u}`)
    })

    const batch = await googleCalendar.sync(new Date(Date.now() - 3_600_000))

    assert.deepEqual(batch.cancelled, [`${CAL}:gone-1`])
    assert.deepEqual(
      batch.episodes.map((e) => e.sourceRef),
      [`${CAL}:live-1`, `${CAL}:gone-2`],
    )
    // The dated cancellation needs no second channel: it arrives as an ordinary
    // episode whose body says cancelled, which is what the reads filter on.
    const dated = batch.episodes.find((e) => e.sourceRef === `${CAL}:gone-2`)!
    assert.equal((dated.body as { status?: string }).status, 'cancelled')
  })
})

describe('a cancelled event is not upcoming', { skip: !url && 'TEST_DATABASE_URL is not set' }, async () => {
  if (!url) return
  const parsed = new URL(url)
  assert.ok(
    ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) && parsed.pathname.includes('test'),
    'TEST_DATABASE_URL must name a loopback-only test database',
  )
  const tag = randomUUID().slice(0, 6)
  const { db, pool, episodes } = await import('../src/store/index.ts')
  const { markEpisodesCancelled } = await import('../src/store/repo.ts')
  const { eq, inArray } = await import('drizzle-orm')
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const { registerTools } = await import('../src/mcp/tools.ts')

  const server = new McpServer({ name: 'cancel-test', version: '0' })
  const client = new Client({ name: 'cancel-test', version: '0' })
  registerTools(server, 'context:read', 'fixture-owner')
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  await client.connect(clientSide)

  const soon = new Date(Date.now() + 2 * 3_600_000)
  const ref = (name: string) => `cancel-${tag}:${name}`
  const rows = await db
    .insert(episodes)
    .values([
      { source: 'gcal_work', sourceRef: ref('keep'), kind: 'calendar_event',
        dedupHash: `keep-${tag}`, occurredAt: soon, body: { summary: `Keep ${tag}`, status: 'confirmed' } },
      { source: 'gcal_work', sourceRef: ref('deleted'), kind: 'calendar_event',
        dedupHash: `deleted-${tag}`, occurredAt: soon, body: { summary: `Deleted ${tag}`, status: 'confirmed' } },
      // The other shape: cancelled already at ingest, because it kept its start.
      { source: 'gcal_personal', sourceRef: ref('dated'), kind: 'calendar_event',
        dedupHash: `dated-${tag}`, occurredAt: soon, body: { summary: `Dated ${tag}`, status: 'cancelled' } },
    ])
    .returning()
  const episodeIds = rows.map((r) => r.id)

  after(async () => {
    await client.close()
    await server.close()
    await db.delete(episodes).where(inArray(episodes.id, episodeIds))
    await pool.end()
  })

  const stored = async (name: string) => {
    const [row] = await db.select().from(episodes).where(eq(episodes.sourceRef, ref(name)))
    return row!
  }

  const call = async (name: string) => {
    const res = await client.callTool({ name, arguments: { hours: 24 } })
    const text = (res.content as { text: string }[]).map((c) => c.text).join('\n')
    assert.ok(!res.isError, text)
    return text
  }

  test('marking is by ref, idempotent, and rehashes so a restore is still seen', async () => {
    const before = await stored('deleted')

    assert.equal(await markEpisodesCancelled('gcal_work', [ref('deleted')]), 1)
    const marked = await stored('deleted')
    assert.equal((marked.body as { status?: string }).status, 'cancelled')
    // The summary survives: the episode is amended, not replaced, because
    // observations carry provenance back to its id.
    assert.equal((marked.body as { summary?: string }).summary, `Deleted ${tag}`)
    // A new hash, or the upsert would treat a restored event as unchanged and
    // the row would stay cancelled for good.
    assert.notEqual(marked.dedupHash, before.dedupHash)

    // Already cancelled, and a ref that was never stored: both no-ops.
    assert.equal(await markEpisodesCancelled('gcal_work', [ref('deleted')]), 0)
    assert.equal(await markEpisodesCancelled('gcal_work', [ref('never-stored')]), 0)
    // Refs are per source: the personal row is not reachable as gcal_work.
    assert.equal(await markEpisodesCancelled('gcal_work', [ref('dated')]), 0)
  })

  test('upcoming and brief leave out both shapes of cancellation', async () => {
    // Idempotent, so this does not depend on the test above having run.
    await markEpisodesCancelled('gcal_work', [ref('deleted')])

    const upcoming = await call('upcoming')
    assert.match(upcoming, new RegExp(`Keep ${tag}`))
    assert.doesNotMatch(upcoming, new RegExp(`Deleted ${tag}`))
    assert.doesNotMatch(upcoming, new RegExp(`Dated ${tag}`))

    const brief = await call('brief')
    assert.match(brief, new RegExp(`Keep ${tag}`))
    assert.doesNotMatch(brief, new RegExp(`Deleted ${tag}`))
    assert.doesNotMatch(brief, new RegExp(`Dated ${tag}`))
  })
})

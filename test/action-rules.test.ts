/**
 * Rules by kind of action: tagging, `rules_for`, the kinds line in
 * `how_i_work`, merging rewordings, and what retirement spares.
 *
 * Same harness as preferences.test.ts: the real MCP tool surface against a
 * real, migrated, local test Postgres, under a freshly named owner.
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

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

describe('rules by kind of action', { skip: TEST_URL ? false : 'TEST_DATABASE_URL is not set' }, async () => {
  if (!TEST_URL) return
  assertSafeTestDatabase(TEST_URL)

  process.env.NODE_ENV = 'test'
  delete process.env.DATABASE_PUBLIC_URL
  process.env.DATABASE_URL = TEST_URL
  process.env.PCL_SELF = `Test Owner ${randomUUID()}`

  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const { registerTools } = await import('../src/mcp/tools.ts')
  const { SERVER_INSTRUCTIONS } = await import('../src/mcp/instructions.ts')
  const { selfEntity, SELF_NAME, workingStyle, retireStalePreferences, raceWindow } = await import('../src/store/preferences.ts')
  const { db, pool, entities, observations } = await import('../src/store/index.ts')
  const { eq } = await import('drizzle-orm')

  const client = new Client({ name: 'test', version: '0' })
  let selfId = ''

  before(async () => {
    const server = new McpServer({ name: 'grimalkin-test', version: '0' }, { instructions: SERVER_INSTRUCTIONS })
    registerTools(server, 'context:read context:write')
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    await client.connect(clientSide)
    selfId = (await selfEntity()).id
  })

  after(async () => {
    await db.delete(entities).where(eq(entities.canonicalName, SELF_NAME))
    await client.close()
    await pool.end()
  })

  async function call(name: string, args: Record<string, unknown>): Promise<string> {
    const r = await client.callTool({ name, arguments: args })
    const first = (r.content as { type: string; text: string }[])[0]
    return first?.text ?? ''
  }
  const row = async (id: string) => (await db.select().from(observations).where(eq(observations.id, id)))[0]!
  /** The full observation id a note_preference reply carries. */
  const idOf = (reply: string) => reply.match(/observation_id: ([0-9a-f-]{36})/)![1]!

  /** Insert a preference directly, for cases that need a set count, confidence or age. */
  async function seed(statement: string, over: Partial<typeof observations.$inferInsert> = {}) {
    const [r] = await db.insert(observations).values({
      entityId: selfId, statement, category: 'preference', confidence: 0.55, observationCount: 1,
      validFrom: new Date(), ...over,
    }).returning()
    return r!
  }

  test('a tagged preference is returned by rules_for its kind, and no other', async () => {
    const reply = await call('note_preference', {
      statement: 'replies to a direct message go in the main conversation, unthreaded',
      applies_to: ['Slack Message'],
    })
    const id = idOf(reply)
    assert.deepEqual((await row(id)).appliesTo, ['slack-message'], 'the kind is normalised to kebab-case')

    const slack = await call('rules_for', { action: 'slack-message' })
    assert.match(slack, /replies to a direct message go in the main conversation/)
    assert.match(slack, new RegExp(`id ${id.slice(0, 8)}`), 'each rule carries the id reinforces takes')

    const email = await call('rules_for', { action: 'email' })
    assert.doesNotMatch(email, /replies to a direct message/)
    assert.match(email, /No rules are stored for "email"/)
    assert.match(email, /slack-message/, 'a miss names the kinds that do have rules')
  })

  test('rules_for returns every tagged rule, however weak, with no cap', async () => {
    for (let i = 0; i < 45; i++) await seed(`calendar rule number ${i} zq${i}`, { appliesTo: ['calendar-invite'] })
    const out = await call('rules_for', { action: 'calendar-invite' })
    assert.equal(out.split('\n').filter((l) => l.startsWith('- ')).length, 45)
  })

  test('recording a tagged preference lists the existing rules of that kind as possible twins', async () => {
    await seed('wants pull request bodies to open with what changed for the user', { appliesTo: ['pull-request'] })
    const reply = await call('note_preference', {
      statement: 'expects a screenshot attached whenever interface work is proposed',
      applies_to: ['pull-request'],
    })
    assert.match(reply, /Existing rules for pull-request/)
    assert.match(reply, /wants pull request bodies to open with what changed for the user/)
  })

  test('how_i_work names the kinds that have rules, with counts, not the rules', async () => {
    const out = await call('how_i_work', {})
    assert.match(out, /rules_for/)
    assert.match(out, /calendar-invite \(45\)/)
    assert.match(out, /slack-message \(1\)/)
    const section = out.slice(out.indexOf('## Rules by action'))
    assert.doesNotMatch(section, /calendar rule number/, 'the section names kinds; it does not carry the rules')
  })

  test('tag_preference sets the kinds without counting as a sighting', async () => {
    const r = await seed('wants issue titles to state the user-visible symptom')
    await call('tag_preference', { preference: r.id.slice(0, 8), applies_to: ['issue', 'pull-request'] })
    let now = await row(r.id)
    assert.deepEqual([...now.appliesTo].sort(), ['issue', 'pull-request'])
    assert.equal(now.observationCount, 1)
    await call('tag_preference', { preference: r.id, applies_to: [] })
    now = await row(r.id)
    assert.deepEqual(now.appliesTo, [], 'an empty list clears a wrong tag')
  })

  test('among equally confident preferences, how_i_work keeps the most observed, not the newest', async () => {
    const old = await seed('veteran preference observed many times qx', {
      confidence: 0.95, observationCount: 81, validFrom: new Date('2020-01-01'),
    })
    await seed('recent ceiling preference one qx', { confidence: 0.95, observationCount: 5 })
    await seed('recent ceiling preference two qx', { confidence: 0.95, observationCount: 5 })
    const top = await workingStyle(2)
    assert.equal(top[0]!.id, old.id)
  })

  test('merge_preferences folds rewordings into the keeper and keeps the evidence', async () => {
    const keep = await seed('wants the whole thread read before replying into it', { observationCount: 2, confidence: 0.67, appliesTo: ['slack-message'] })
    const a = await seed('expects earlier messages checked before a follow-up is drafted', { observationCount: 3, confidence: 0.79, appliesTo: ['email'] })
    const b = await seed('wants a question read against the prior conversation first')
    const out = await call('merge_preferences', { keep: keep.id, fold: [a.id.slice(0, 8), b.id] })
    assert.match(out, /seen 6×/)

    const k = await row(keep.id)
    assert.equal(k.observationCount, 6)
    assert.ok(Math.abs(k.confidence - 0.95) < 0.001, 'six sightings reach the ceiling')
    assert.deepEqual([...k.appliesTo].sort(), ['email', 'slack-message'])
    for (const id of [a.id, b.id]) {
      const f = await row(id)
      assert.ok(f.invalidatedAt, 'a folded row is retired')
      assert.equal(f.invalidatedBy, keep.id, 'and points at what absorbed it')
    }
  })

  test('merge_preferences changes nothing when an id is unknown or is the keeper itself', async () => {
    const keep = await seed('keeper for the refusal case qy', { observationCount: 2, confidence: 0.67 })
    const a = await seed('folded for the refusal case qy')
    await call('merge_preferences', { keep: keep.id, fold: [a.id, '00000000-dead-beef-0000-000000000000'] })
    await call('merge_preferences', { keep: keep.id, fold: [keep.id] })
    assert.equal((await row(keep.id)).observationCount, 2)
    assert.equal((await row(a.id)).invalidatedAt, null)
  })

  test('a merge or a tag that loses a race with a retirement changes nothing', async () => {
    // The race, made deterministic: another writer retires the row after the
    // tool has read it and before it writes. That writer is on its own
    // connection, as the retirement sweep and move_facts are.
    const keep = await seed('keeper for the race case qv', { observationCount: 2, confidence: 0.67 })
    const a = await seed('folded for the race case qv')
    const lone = await seed('tagged for the race case qv')
    const retire = (id: string) => async () => {
      await db.update(observations).set({ invalidatedAt: new Date() }).where(eq(observations.id, id))
    }
    try {
      raceWindow.afterRead = retire(a.id)
      const merged = await call('merge_preferences', { keep: keep.id, fold: [a.id] })
      assert.match(merged, /changed while the merge ran/)
      assert.equal((await row(keep.id)).observationCount, 2, 'the keeper gains nothing from a row it did not absorb')
      assert.equal((await row(a.id)).invalidatedBy, null, 'the raced row is not claimed by the keeper')

      raceWindow.afterRead = retire(lone.id)
      const tagged = await call('tag_preference', { preference: lone.id, applies_to: ['email'] })
      assert.match(tagged, /No live preference matches/)
      assert.deepEqual((await row(lone.id)).appliesTo, [])
    } finally {
      raceWindow.afterRead = undefined
    }
  })

  test('retirement spares a once-seen rule that is tagged, and still retires an untagged one', async () => {
    const longAgo = new Date(Date.now() - 90 * 86_400_000)
    const tagged = await seed('old tagged rule nobody has repeated qw', { createdAt: longAgo, appliesTo: ['email'] })
    const plain = await seed('old untagged one-off nobody has repeated qw', { createdAt: longAgo })
    await retireStalePreferences()
    assert.equal((await row(tagged.id)).invalidatedAt, null)
    assert.ok((await row(plain.id)).invalidatedAt)
  })

  test('the server tells every client when to ask for rules', () => {
    assert.match(SERVER_INSTRUCTIONS, /rules_for/)
    assert.equal(client.getInstructions(), SERVER_INSTRUCTIONS)
  })
})

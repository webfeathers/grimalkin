/**
 * Facts that name the subject but live on an entity it has no link to.
 *
 * Measured on production 2026-12-11: get_context("Jake Jacobson") returned no
 * facts, while search("Jake") found ten session digests naming him in full.
 * Every one was stored on the "Session digests" entity, which has no link to
 * him, so the one-hop neighbour walk never reached them. These tests pin the
 * fix: an unlinked fact that names the subject in full comes back, labelled
 * with the entity it lives on, and a bare first name is not enough.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const url = process.env.TEST_DATABASE_URL

describe('facts that mention the subject elsewhere', { skip: !url && 'TEST_DATABASE_URL is not set' }, async () => {
  if (!url) return
  const parsed = new URL(url)
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) && parsed.pathname.includes('test'),
    'TEST_DATABASE_URL must name a loopback-only test database')
  process.env.NODE_ENV = 'test'
  delete process.env.DATABASE_PUBLIC_URL
  process.env.DATABASE_URL = url
  process.env.PCL_SELF = `Mentions Owner ${randomUUID()}`
  const { db, pool, entities, observations } = await import('../src/store/index.ts')
  const { inArray } = await import('drizzle-orm')
  const { assembleContext, headline } = await import('../src/retrieval/index.ts')
  const { selfEntity } = await import('../src/store/preferences.ts')

  const tag = randomUUID().slice(0, 8)
  const personName = `Quill Hartwell${tag}`
  const first = 'Quill'
  const [person] = await db.insert(entities).values({ type: 'person', canonicalName: personName }).returning()
  const [digests] = await db.insert(entities).values({ type: 'project', canonicalName: `Session digests ${tag}` }).returning()
  const entityIds = [person!.id, digests!.id]
  const now = new Date()
  await db.insert(observations).values([
    { entityId: digests!.id, statement: `Session digest: ${personName} merged hub PR 70 and set its keys`, category: 'event', confidence: 0.95, validFrom: now },
    { entityId: digests!.id, statement: `Session digest: ${first} said the deploy can wait`, category: 'event', confidence: 0.95, validFrom: now },
    { entityId: digests!.id, statement: 'Session digest: nobody in particular fixed a typo', category: 'event', confidence: 0.95, validFrom: now },
  ])

  after(async () => {
    const self = await selfEntity()
    await db.delete(entities).where(inArray(entities.id, [...entityIds, self.id]))
    await pool.end()
  })

  test('an unlinked fact that names the subject in full is returned, labelled with where it lives', async () => {
    const b = await assembleContext(personName)
    assert.ok(b)
    const hit = b.facts.find((f) => f.statement.includes('merged hub PR 70'))
    assert.ok(hit, `expected the digest naming ${personName}; got ${JSON.stringify(b.facts.map((f) => f.statement))}`)
    assert.equal(hit.via?.name, digests!.canonicalName)
    assert.equal(hit.via?.relation, 'mentions')
  })

  test('a first name alone does not pull an unlinked fact in', async () => {
    const b = await assembleContext(personName)
    assert.ok(b)
    assert.ok(!b.facts.some((f) => f.statement.includes('the deploy can wait')))
    assert.ok(!b.facts.some((f) => f.statement.includes('nobody in particular')))
  })

  test("the subject's own facts still rank ahead of a mention", async () => {
    await db.insert(observations).values({ entityId: person!.id, statement: `${personName} owns the hub`, category: 'attribute', confidence: 0.95, validFrom: now })
    const b = await assembleContext(personName)
    assert.ok(b)
    assert.equal(b.facts[0]?.statement, `${personName} owns the hub`)
    assert.ok(b.facts.some((f) => f.via?.relation === 'mentions'))
  })

  test('a headline (no neighbour walk) never pulls in mentions', async () => {
    const h = await headline(personName)
    assert.ok(h)
    assert.ok(!h.line.includes('merged hub PR 70'))
  })
})

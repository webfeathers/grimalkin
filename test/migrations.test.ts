/**
 * Migrations apply to an empty database, report what is pending, and can be
 * applied again.
 *
 * This file has its own database. Re-applying migrations takes table-wide
 * locks, and the other suites share one database and run at the same time: when
 * this lived among them, a migration's ALTER TABLE and another suite's cleanup
 * deadlocked, and every migration added made that likelier.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import pg from 'pg'

const url = process.env.TEST_DATABASE_URL

describe('migrations on a database of their own', { skip: !url && 'TEST_DATABASE_URL is not set' }, async () => {
  if (!url) return
  const shared = new URL(url)
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(shared.hostname) && shared.pathname.includes('test'),
    'TEST_DATABASE_URL must name a loopback-only test database')

  // A scratch database beside the shared one, on the same loopback server.
  const name = `grimalkin_test_migrations_${randomUUID().replace(/-/g, '').slice(0, 10)}`
  const admin = new pg.Client({ connectionString: url })
  await admin.connect()
  await admin.query(`create database ${name}`)
  const scratch = new URL(url)
  scratch.pathname = `/${name}`

  process.env.NODE_ENV = 'test'
  delete process.env.DATABASE_PUBLIC_URL
  process.env.DATABASE_URL = scratch.toString()
  const { db, pool } = await import('../src/store/index.ts')
  const { sql } = await import('drizzle-orm')
  const { applyMigrations, migrationState } = await import('../src/store/migrate.ts')

  after(async () => {
    await pool.end()
    // pool.end() can resolve while a connection it opened is still attached:
    // measured under load, one backend survived it, idle. Dropping `with
    // (force)` then terminates that backend, and node:test reports the error as
    // asynchronous activity after the last test ended -- failing this whole
    // file, with nothing wrong in the migrations. Wait for the backends to go
    // and drop without terminating anything.
    for (let i = 0; i < 100; i++) {
      const left = await admin.query<{ n: number }>(
        'select count(*)::int as n from pg_stat_activity where datname = $1', [name])
      if (left.rows[0]!.n === 0) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    await admin.query(`drop database if exists ${name}`)
    await admin.end()
  })

  const journal = JSON.parse(await readFile(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8')) as {
    entries: { when: number; tag: string }[]
  }

  test('an empty database needs no extension and ends up current', async () => {
    assert.equal(await migrationState(), 'unknown')
    await applyMigrations()
    assert.equal(await migrationState(), 'current')
    const extensions = await db.execute(sql`select extname from pg_extension order by 1`)
    assert.deepEqual(extensions.rows.map((r: any) => r.extname), ['plpgsql'])
    const applied = await db.execute(sql`select count(*)::int as n from drizzle.__drizzle_migrations`)
    assert.equal((applied.rows[0] as { n: number }).n, journal.entries.length)
  })

  test('applying again changes nothing, and a missing migration is named and re-applied', async () => {
    await applyMigrations()
    assert.equal(await migrationState(), 'current')
    // The state must be able to say "pending": remove the journal rows from the
    // FTS migration onward and it names that migration, then applying re-runs
    // it (and every later one) and recreates the indexes. The count comes from
    // the journal so a newer migration does not move the test off 0009.
    const fts = journal.entries.find((e) => e.tag === '0009_fts_indexes')!
    const fromFts = journal.entries.filter((e) => e.when >= fts.when).length
    await db.execute(sql`delete from drizzle.__drizzle_migrations where created_at >= ${fts.when}`)
    await db.execute(sql`drop index if exists observations_statement_fts_idx`)
    await db.execute(sql`drop index if exists episodes_body_fts_idx`)
    assert.equal(await migrationState(), `${fromFts} pending (next: 0009_fts_indexes)`)
    await applyMigrations()
    assert.equal(await migrationState(), 'current')
    const rows = await db.execute(sql`select indexname from pg_indexes where indexname in ('observations_statement_fts_idx', 'episodes_body_fts_idx') order by 1`)
    assert.deepEqual(rows.rows.map((r: any) => r.indexname), ['episodes_body_fts_idx', 'observations_statement_fts_idx'])
  })
})

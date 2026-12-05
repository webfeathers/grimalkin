import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { runtimeDatabaseUrl, toolingDatabaseUrl } from '../src/store/url.ts'

const saved = {
  NODE_ENV: process.env.NODE_ENV,
  DATABASE_URL: process.env.DATABASE_URL,
  DATABASE_PUBLIC_URL: process.env.DATABASE_PUBLIC_URL,
}

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

function unset() {
  delete process.env.DATABASE_URL
  delete process.env.DATABASE_PUBLIC_URL
}

test('a missing database URL names the variable to set, on any host', () => {
  unset()
  process.env.NODE_ENV = 'development'
  for (const fn of [runtimeDatabaseUrl, toolingDatabaseUrl]) {
    assert.throws(fn, (e: Error) => {
      assert.match(e.message, /Set DATABASE_URL/)
      assert.doesNotMatch(e.message, /railway/i)
      return true
    })
  }
  process.env.NODE_ENV = 'production'
  assert.throws(runtimeDatabaseUrl, /DATABASE_URL is not set/)
})

test('services use DATABASE_URL in production, tooling prefers the public URL', () => {
  process.env.DATABASE_URL = 'postgres://private/db'
  process.env.DATABASE_PUBLIC_URL = 'postgres://public/db'
  process.env.NODE_ENV = 'production'
  assert.equal(runtimeDatabaseUrl(), 'postgres://private/db')
  process.env.NODE_ENV = 'development'
  assert.equal(runtimeDatabaseUrl(), 'postgres://public/db')
  assert.equal(toolingDatabaseUrl(), 'postgres://public/db')
})

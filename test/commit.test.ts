/**
 * /healthz names the running commit on any host: the Dockerfile's GIT_COMMIT
 * first, then the variables some hosts set themselves. No database.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildCommit } from '../src/mcp/commit.ts'

const SHA = '0123456789abcdef0123456789abcdef01234567'

test('GIT_COMMIT names the commit, shortened, and wins over a host variable', () => {
  assert.equal(buildCommit({ GIT_COMMIT: SHA }), '0123456')
  assert.equal(buildCommit({ GIT_COMMIT: SHA, RAILWAY_GIT_COMMIT_SHA: 'fedcba9876543210' }), '0123456')
})

test("a host's own commit variable is used when GIT_COMMIT is absent or empty", () => {
  assert.equal(buildCommit({ RAILWAY_GIT_COMMIT_SHA: 'fedcba9876543210' }), 'fedcba9')
  assert.equal(buildCommit({ RENDER_GIT_COMMIT: 'abcdef1234567890' }), 'abcdef1')
  // An image built without --build-arg GIT_COMMIT carries it as an empty string.
  assert.equal(buildCommit({ GIT_COMMIT: '', RAILWAY_GIT_COMMIT_SHA: 'fedcba9876543210' }), 'fedcba9')
  assert.equal(buildCommit({ GIT_COMMIT: '  ', RENDER_GIT_COMMIT: 'abcdef1234567890' }), 'abcdef1')
})

test('with no commit anywhere the answer is unknown, never a guess', () => {
  assert.equal(buildCommit({}), 'unknown')
  assert.equal(buildCommit({ GIT_COMMIT: '' }), 'unknown')
  assert.equal(buildCommit({ GIT_COMMIT: 'unknown', RAILWAY_GIT_COMMIT_SHA: 'fedcba9876543210' }), 'fedcba9')
})

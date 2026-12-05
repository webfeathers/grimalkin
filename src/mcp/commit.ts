/**
 * The commit this process was built from, for /healthz, so "which code is
 * live" is one unauthenticated GET on any host.
 *
 * GIT_COMMIT is the host-neutral source: the Dockerfile sets it from a build
 * argument of the same name. The others are what some hosts set on their own
 * at runtime, so a deployment there reports its commit with no setup. The first
 * non-empty one wins; with none, the answer is `unknown`, never a guess.
 */
const SOURCES = ['GIT_COMMIT', 'RAILWAY_GIT_COMMIT_SHA', 'RENDER_GIT_COMMIT'] as const

export function buildCommit(env: Record<string, string | undefined> = process.env): string {
  for (const name of SOURCES) {
    const value = env[name]?.trim()
    if (value && value !== 'unknown') return value.slice(0, 7)
  }
  return 'unknown'
}

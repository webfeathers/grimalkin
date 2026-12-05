/**
 * Most setups have one connection string, in DATABASE_URL, and nothing here
 * matters. Some hosts (Railway among them) give the database two, and they are
 * not interchangeable:
 *
 *   DATABASE_URL         → a private hostname: free, fast, and ONLY resolvable
 *                          from inside the host's network.
 *   DATABASE_PUBLIC_URL  → a public proxy: reachable anywhere, slower, and
 *                          often billed for egress.
 *
 * So the right choice depends on *where the process runs*, not on preference:
 *
 *   - Deployed services (mcp, worker) run on the host → private URL.
 *   - CLI tooling (migrations, doctor) runs on a laptop → public URL.
 *
 * Getting this wrong fails opaquely: drizzle-kit swallows the connection error
 * and just exits 1 under a spinner.
 */

/**
 * For long-lived services (mcp, worker).
 *
 * In production these run on the host, where the private URL is correct —
 * free, fast, and not exposed. Outside production a private hostname does not
 * resolve, and the failure is confusing: the app boots fine and then every
 * query dies with `ENOTFOUND <private host>`, which reads like a database
 * outage rather than a config mismatch.
 *
 * So: production uses the private URL, everything else prefers the public one.
 */
export function runtimeDatabaseUrl(): string {
  const isProd = process.env.NODE_ENV === 'production'
  const url = isProd
    ? process.env.DATABASE_URL
    : (process.env.DATABASE_PUBLIC_URL ?? process.env.DATABASE_URL)
  if (!url) {
    throw new Error(
      isProd
        ? 'DATABASE_URL is not set'
        : 'Neither DATABASE_PUBLIC_URL nor DATABASE_URL is set. Set DATABASE_URL in the environment or in .env.',
    )
  }
  return url
}

/**
 * For CLI tooling run from a developer machine. Prefers the publicly routable
 * URL, because the private hostname does not resolve off-platform.
 *
 * In production we simply do not set DATABASE_PUBLIC_URL on the app services,
 * so this collapses to the private URL there.
 */
export function toolingDatabaseUrl(): string {
  const url = process.env.DATABASE_PUBLIC_URL ?? process.env.DATABASE_URL
  if (!url) {
    throw new Error(
      'Neither DATABASE_PUBLIC_URL nor DATABASE_URL is set. Set DATABASE_URL in the environment or ' +
        "in .env, or DATABASE_PUBLIC_URL if your host gives the database a separate public URL.",
    )
  }
  return url
}

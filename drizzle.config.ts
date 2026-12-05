import type { Config } from 'drizzle-kit'
import { toolingDatabaseUrl } from './src/store/url.ts'

// Migrations run from a laptop, so this prefers the publicly routable URL: a
// host's private database hostname does not resolve off its network.
export default {
  schema: './src/store/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: { url: toolingDatabaseUrl() },
} satisfies Config

-- The deriver and the reviewed-memory path were removed; nothing has read or
-- written these since. oauth_consents was written on every approval and never
-- read. IF EXISTS throughout, as in 0009: the worker and a hand-run
-- `pnpm db:migrate` can both apply this, and the second must find nothing to do.
DROP TABLE IF EXISTS "memory_proposals";--> statement-breakpoint
DROP TABLE IF EXISTS "derivation_runs";--> statement-breakpoint
DROP TABLE IF EXISTS "provider_spend_reservations";--> statement-breakpoint
DROP TABLE IF EXISTS "oauth_consents";--> statement-breakpoint
DROP INDEX IF EXISTS "episodes_unprocessed_idx";--> statement-breakpoint
ALTER TABLE "entities" DROP COLUMN IF EXISTS "tsv";--> statement-breakpoint
ALTER TABLE "episodes" DROP COLUMN IF EXISTS "processed_at";--> statement-breakpoint
ALTER TABLE "episodes" DROP COLUMN IF EXISTS "tsv";--> statement-breakpoint
ALTER TABLE "observations" DROP COLUMN IF EXISTS "tsv";

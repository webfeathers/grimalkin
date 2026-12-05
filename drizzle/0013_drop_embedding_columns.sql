-- Databases created before the vector extension was dropped still carry these
-- columns. Nothing ever read or wrote them. On a newer database this does nothing.
ALTER TABLE "entities" DROP COLUMN IF EXISTS "embedding";--> statement-breakpoint
ALTER TABLE "episodes" DROP COLUMN IF EXISTS "embedding";--> statement-breakpoint
ALTER TABLE "observations" DROP COLUMN IF EXISTS "embedding";
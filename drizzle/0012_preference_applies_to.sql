-- IF NOT EXISTS is hand-added, as in 0009 and 0011: the worker and a hand-run
-- `pnpm db:migrate` can both apply this, and the second must carry on.
ALTER TABLE "observations" ADD COLUMN IF NOT EXISTS "applies_to" text[] DEFAULT '{}' NOT NULL;

/**
 * Repository functions. The only place ingestion touches SQL.
 */
import { createHash } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from './index.ts'
import { episodes, syncState, type NewEpisode, type Source } from './schema.ts'

export const contentHash = (body: unknown) =>
  createHash('sha256').update(JSON.stringify(body)).digest('hex')

/**
 * Idempotent upsert on (source, source_ref).
 *
 * Re-running a connector over an overlapping window must be harmless — that is
 * what makes a watermark safe to rewind. When the payload is unchanged we leave
 * the row alone entirely, so `processed_at` survives and the deriver doesn't
 * redo work. When it HAS changed we clear `processed_at`, which re-queues it:
 * a moved meeting is new information.
 */
export async function upsertEpisodes(rows: NewEpisode[]): Promise<{
  inserted: number
  updated: number
  changedEpisodeIds: string[]
}> {
  if (!rows.length) return { inserted: 0, updated: 0, changedEpisodeIds: [] }

  const result = await db
    .insert(episodes)
    .values(rows)
    .onConflictDoUpdate({
      target: [episodes.source, episodes.sourceRef],
      set: {
        body: sql`excluded.body`,
        occurredAt: sql`excluded.occurred_at`,
        kind: sql`excluded.kind`,
        dedupHash: sql`excluded.dedup_hash`,
        processedAt: sql`null`,
      },
      // Only touch the row when the content actually differs.
      setWhere: sql`${episodes.dedupHash} is distinct from excluded.dedup_hash`,
    })
    .returning({ id: episodes.id, ingestedAt: episodes.ingestedAt })

  // Rows whose ingestedAt is very recent were inserts; the rest were updates.
  // Good enough for reporting — the exact split isn't load-bearing.
  const now = Date.now()
  const inserted = result.filter(
    (r) => now - new Date(r.ingestedAt).getTime() < 5000,
  ).length
  return {
    inserted,
    updated: result.length - inserted,
    changedEpisodeIds: result.map((row) => row.id),
  }
}

/**
 * Mark stored episodes as cancelled, by the provider's own ref.
 *
 * The deletion path for a source that reports a removal as a tombstone with no
 * start time: there is nothing to upsert, so the stored version is amended
 * instead. `status: 'cancelled'` in the body is what the calendar reads filter
 * on, and it is the same field a cancelled-but-still-dated event already
 * carries, so both shapes of deletion read identically downstream.
 *
 * Amended, not deleted: an observation's provenance points at the episode id,
 * and a hard delete would leave facts pointing at nothing.
 *
 * `dedup_hash` is recomputed from the new body rather than left alone. The
 * upsert skips a row whose hash is unchanged, so keeping the pre-cancellation
 * hash would make a RESTORED event (same body as before it was deleted) look
 * unchanged, and it would stay marked cancelled forever.
 */
export async function markEpisodesCancelled(
  source: Source,
  sourceRefs: string[],
): Promise<number> {
  const refs = [...new Set(sourceRefs)]
  if (!refs.length) return 0

  const rows = await db
    .select({ id: episodes.id, body: episodes.body })
    .from(episodes)
    .where(and(eq(episodes.source, source), inArray(episodes.sourceRef, refs)))

  let marked = 0
  for (const row of rows) {
    const body = (row.body ?? {}) as Record<string, unknown>
    if (body.status === 'cancelled') continue
    const next = { ...body, status: 'cancelled' }
    await db
      .update(episodes)
      .set({ body: next, dedupHash: contentHash(next) })
      .where(eq(episodes.id, row.id))
    marked++
  }
  return marked
}

export async function getSyncState(source: Source) {
  const rows = await db
    .select()
    .from(syncState)
    .where(eq(syncState.source, source))
    .limit(1)
  return rows[0] ?? null
}

export async function setSyncState(
  source: Source,
  patch: { lastSyncedAt?: Date; cursor?: string | null; lastError?: string | null },
) {
  await db
    .insert(syncState)
    .values({ source, lastRunAt: new Date(), ...patch })
    .onConflictDoUpdate({
      target: syncState.source,
      set: { lastRunAt: new Date(), ...patch },
    })
}

/**
 * Working-style preferences — the part that beats a hand-written CLAUDE.md.
 *
 * A static instructions file has three failure modes this is built to avoid:
 * it is written once and never revisited, it carries no evidence for anything
 * it claims, and a line that stopped being true looks exactly like a line that
 * is still true.
 *
 * So preferences here behave differently from every other observation:
 *
 *  - REINFORCEMENT, NOT DUPLICATION. Ordinary facts get deduplicated by
 *    reflection — two rows saying the same thing is noise. But a preference
 *    observed on five separate occasions is *stronger evidence* than one seen
 *    once, and collapsing them would throw that away. So a repeat observation
 *    raises confidence and the observation count instead of inserting a twin.
 *  - CONFIDENCE STARTS LOW. A single instance of someone asking for shorter
 *    answers may be about that one answer. It takes repetition to become "how
 *    the owner works", and the number should say so.
 *  - CONTRADICTION IS VISIBLE. Superseding is explicit, so "prefers X" giving
 *    way to "prefers Y" leaves a trail rather than silently overwriting.
 */
import { and, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm'
import { db } from './index.ts'
import { entities, observations, type Entity } from './schema.ts'
import { lockLegacyEntity, liveCorrectionRows, retireCorrectionRows, type MemoryTx } from './remember.ts'
import { RESTATEMENT_THRESHOLD, similarity } from './similarity.ts'
import { OWNER_NAME } from '../owner.ts'

/** Who the preferences are about: `PCL_SELF`, see src/owner.ts. */
export const SELF_NAME = OWNER_NAME

/** First observation of a preference. Deliberately tentative. */
const INITIAL_CONFIDENCE = 0.55

/** Each independent re-observation closes part of the gap to certainty. */
const REINFORCEMENT_STEP = 0.12

/** Never reaches 1.0 — a behavioural inference is not a stated fact. */
const CONFIDENCE_CEILING = 0.95

async function findSelfEntity(): Promise<Entity | undefined> {
  const [found] = await db
    .select()
    .from(entities)
    .where(and(sql`lower(${entities.canonicalName}) = lower(${SELF_NAME})`, isNull(entities.mergedInto)))
    .limit(1)
  return found
}

export async function selfEntity(): Promise<Entity> {
  const found = await findSelfEntity()
  if (found) return found

  const [created] = await db
    .insert(entities)
    .values({ type: 'person', canonicalName: SELF_NAME, summary: 'The owner of this context layer' })
    .returning()
  return created!
}

/**
 * Restatement detection now lives in `./similarity.ts`, shared with `remember`
 * so facts and preferences agree on what "the same thing said again" means.
 * Behaviour here is unchanged: same tokeniser, same 0.55 threshold, and the
 * reasoning for that number is documented alongside it.
 */

/**
 * How close an existing preference must be to be offered back as a possible
 * twin when a new one is recorded. Deliberately far below the merge threshold:
 * measured 2026-09-10, a same-meaning rewording of a real preference scored
 * 0.14 against it, and 162 of 417 stored preferences restated another one while
 * no pair scored above 0.52. Wording alone cannot catch those, so the job of
 * this list is to put the likely twin in front of the caller, who can judge.
 */
const NEAR_MATCH_FLOOR = 0.1
const NEAR_MATCH_LIMIT = 3

/**
 * A kind of action, as stored: lower-case words joined by hyphens
 * (`slack-message`, `pull-request`). The set is open. The owner's outward
 * actions are not the next owner's, so a kind exists once a rule carries it.
 */
const KIND = /^[a-z0-9][a-z0-9-]{1,39}$/

/** Normalise caller-supplied kinds; throws on one that cannot be made a kind. */
export function normalizeKinds(raw: readonly string[] | undefined): string[] {
  const out = new Set<string>()
  for (const r of raw ?? []) {
    const k = r.trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
    if (!KIND.test(k)) throw new Error(`"${r}" is not a usable kind of action. Use short lower-case words joined by hyphens, such as slack-message.`)
    out.add(k)
  }
  return [...out].sort()
}

export interface NearMatch {
  id: string
  statement: string
  score: number
}

export type PreferenceResult = (
  | {
      action: 'recorded'
      id: string
      statement: string
      confidence: number
      observations: number
      /** Closest existing preferences, strongest first — possible twins. */
      nearest: NearMatch[]
      /** Every other live rule for the kinds this one was tagged with. */
      sameKind: { kind: string; rules: { id: string; statement: string; observations: number }[] }[]
    }
  | {
      action: 'reinforced'
      id: string
      /** The stored wording, which is kept; the new wording is not. */
      statement: string
      confidence: number
      observations: number
      /** `id` when the caller named the preference, `wording` when similarity found it. */
      matchedBy: 'id' | 'wording'
      score: number
    }
  | { action: 'not_found'; reinforces: string }
  | { action: 'ambiguous'; reinforces: string; candidates: number }
) & { retired?: { id: string; statement: string; category: string }[] }

async function livePreferences(entityId: string, tx: MemoryTx) {
  return tx
    .select()
    .from(observations)
    .where(
      and(
        eq(observations.entityId, entityId),
        eq(observations.category, 'preference'),
        isNull(observations.invalidatedAt),
      ),
    )
}

type Row = Awaited<ReturnType<typeof livePreferences>>[number]

/**
 * Reinforce one preference. The increments happen in SQL rather than from the
 * row we read: several sessions write preferences concurrently, and a
 * read-modify-write would let two simultaneous reinforcements count as one.
 */
async function reinforce(
  tx: MemoryTx,
  row: Row,
  matchedBy: 'id' | 'wording',
  score: number,
  episodeId?: string,
  kinds: string[] = [],
): Promise<PreferenceResult> {
  const [updated] = await tx
    .update(observations)
    .set({
      ...(kinds.length ? { appliesTo: [...new Set([...row.appliesTo, ...kinds])].sort() } : {}),
      confidence: sql`least(${CONFIDENCE_CEILING}, ${observations.confidence} + ${REINFORCEMENT_STEP})`,
      observationCount: sql`${observations.observationCount} + 1`,
      ...(episodeId
        ? { sourceEpisodeIds: sql`array_append(${observations.sourceEpisodeIds}, ${episodeId}::uuid)` }
        : {}),
    })
    .where(eq(observations.id, row.id))
    .returning()

  return {
    action: 'reinforced',
    id: row.id,
    statement: row.statement,
    confidence: updated!.confidence,
    observations: updated!.observationCount,
    matchedBy,
    score,
  }
}

/**
 * Record a working-style preference, reinforcing an existing one if this is
 * really the same trait seen again.
 *
 * Two ways to reinforce, because wording alone cannot do it reliably:
 *  - `reinforces`: the caller names the preference by id (a full id or an
 *    unambiguous prefix of at least 8 characters, as shown in `how_i_work`).
 *    This is the reliable path. A re-observation is usually written fresh from
 *    a new incident and shares few words with the stored line.
 *  - Similarity: without `reinforces`, the BEST-scoring live preference at or
 *    above the restatement threshold is reinforced. This catches a near-verbatim
 *    restatement and nothing looser.
 *
 * A `reinforces` id that matches nothing records nothing. The caller asked to
 * strengthen something specific, so writing a new row instead would be the
 * silent duplicate this function exists to prevent.
 */
export async function notePreference(args: {
  statement: string
  reinforces?: string
  /** Kinds of action this preference governs; see `rulesFor`. */
  appliesTo?: string[]
  episodeId?: string
  supersedes?: string[]
  expectedEntityId?: string
}): Promise<PreferenceResult> {
  const self = await selfEntity()
  if (args.expectedEntityId && args.expectedEntityId !== self.id) throw new Error('Owner entity changed; resolve it again')
  return db.transaction(async tx => {
    await lockLegacyEntity(tx, self.id)
    const now = new Date()
    await liveCorrectionRows(tx, self.id, args.supersedes ?? [], now)
    const result = await notePreferenceLocked(tx, self.id, args)
    if (result.action !== 'recorded' && result.action !== 'reinforced') return result
    const retired = await retireCorrectionRows(tx, self.id, args.supersedes ?? [], result.id, now)
    return { ...result, retired }
  })
}

async function notePreferenceLocked(tx: MemoryTx, entityId: string, args: {
  statement: string; reinforces?: string; episodeId?: string; appliesTo?: string[];
}): Promise<PreferenceResult> {
  const kinds = normalizeKinds(args.appliesTo)
  const existing = await livePreferences(entityId, tx)

  if (args.reinforces) {
    const key = args.reinforces.trim().toLowerCase()
    const hits = existing.filter((o) => o.id.startsWith(key))
    if (hits.length === 0) return { action: 'not_found', reinforces: args.reinforces }
    if (hits.length > 1) {
      return { action: 'ambiguous', reinforces: args.reinforces, candidates: hits.length }
    }
    const row = hits[0]!
    return reinforce(tx, row, 'id', similarity(row.statement, args.statement), args.episodeId, kinds)
  }

  // Best match, not first match: with hundreds of rows in no particular order,
  // "the first one over the threshold" reinforced an arbitrary row.
  const ranked = existing
    .map((row) => ({ row, score: similarity(row.statement, args.statement) }))
    .sort((a, b) => b.score - a.score || b.row.observationCount - a.row.observationCount)

  const best = ranked[0]
  if (best && best.score >= RESTATEMENT_THRESHOLD) {
    return reinforce(tx, best.row, 'wording', best.score, args.episodeId, kinds)
  }

  const [created] = await tx
    .insert(observations)
    .values({
      entityId,
      statement: args.statement,
      category: 'preference',
      confidence: INITIAL_CONFIDENCE,
      observationCount: 1,
      validFrom: new Date(),
      sourceEpisodeIds: args.episodeId ? [args.episodeId] : [],
      appliesTo: kinds,
    })
    .returning()

  return {
    action: 'recorded',
    id: created!.id,
    statement: args.statement,
    confidence: INITIAL_CONFIDENCE,
    observations: 1,
    nearest: ranked
      .filter((r) => r.score >= NEAR_MATCH_FLOOR)
      .slice(0, NEAR_MATCH_LIMIT)
      .map((r) => ({ id: r.row.id, statement: r.row.statement, score: r.score })),
    // Wording cannot find a twin (see NEAR_MATCH_FLOOR), but a shared kind
    // can: every rule about the same act is a short list the writer can read.
    sameKind: kinds.map((kind) => ({
      kind,
      rules: existing
        .filter((o) => o.appliesTo.includes(kind))
        .sort((a, b) => b.observationCount - a.observationCount)
        .map((o) => ({ id: o.id, statement: o.statement, observations: o.observationCount })),
    })),
  }
}

// ── Rules by kind of action ──────────────────────────────────────────────────

export interface Rule {
  id: string
  statement: string
  confidence: number
  observations: number
  since: Date
}

/**
 * Every live preference tagged with `kind`, most observed first.
 *
 * No cap, unlike `workingStyle`: these are read at the moment of acting, and a
 * rule dropped from the list is a rule broken. The size is bounded by what the
 * owner has actually said about one kind of action.
 */
export async function rulesFor(kind: string): Promise<Rule[]> {
  const self = await findSelfEntity()
  if (!self) return []
  const rows = await db
    .select()
    .from(observations)
    .where(
      and(
        eq(observations.entityId, self.id),
        eq(observations.category, 'preference'),
        isNull(observations.invalidatedAt),
        sql`${observations.appliesTo} @> ARRAY[${kind}]::text[]`,
      ),
    )
    .orderBy(desc(observations.observationCount), desc(observations.validFrom))
  return rows.map((r) => ({
    id: r.id, statement: r.statement, confidence: r.confidence, observations: r.observationCount, since: r.validFrom,
  }))
}

/** The kinds that have at least one live rule, with how many. */
export async function actionKinds(): Promise<{ kind: string; count: number }[]> {
  const self = await findSelfEntity()
  if (!self) return []
  const rows = await db
    .select({ appliesTo: observations.appliesTo })
    .from(observations)
    .where(
      and(
        eq(observations.entityId, self.id),
        eq(observations.category, 'preference'),
        isNull(observations.invalidatedAt),
        sql`${observations.appliesTo} <> '{}'`,
      ),
    )
  const counts = new Map<string, number>()
  for (const r of rows) for (const k of r.appliesTo) counts.set(k, (counts.get(k) ?? 0) + 1)
  return [...counts].map(([kind, count]) => ({ kind, count })).sort((x, y) => x.kind.localeCompare(y.kind))
}

export type LookupResult<T> =
  | ({ action: 'ok' } & T)
  | { action: 'not_found'; ref: string }
  | { action: 'ambiguous'; ref: string; candidates: number }

/** One live preference by full id or an unambiguous prefix of 8+ characters. */
function pick(existing: Row[], ref: string): Row | { action: 'not_found' | 'ambiguous'; ref: string; candidates: number } {
  const key = ref.trim().toLowerCase()
  const hits = key.length >= 8 ? existing.filter((o) => o.id.startsWith(key)) : []
  if (hits.length === 1) return hits[0]!
  return { action: hits.length ? 'ambiguous' : 'not_found', ref, candidates: hits.length }
}

/** The row is still what it was when read: this owner's, a preference, and live. */
const stillLivePreference = (entityId: string) =>
  and(
    eq(observations.entityId, entityId),
    eq(observations.category, 'preference'),
    isNull(observations.invalidatedAt),
  )

class MergeRaced extends Error {}

/**
 * Test seam: runs between the read and the writes of `tagPreference` and
 * `mergePreferences`, which is where a concurrent retirement or move lands.
 * Nothing sets it outside the tests.
 */
export const raceWindow: { afterRead?: () => Promise<void> } = {}

/**
 * Set the kinds of action a preference governs. This is not a sighting: the
 * count and confidence are left alone, so tagging what is already stored does
 * not manufacture evidence. The list replaces what was there, so a wrong tag
 * is corrected by sending the right list, and `[]` clears it.
 */
export async function tagPreference(args: { preference: string; appliesTo: string[] }): Promise<
  LookupResult<{ id: string; statement: string; appliesTo: string[] }>
> {
  const kinds = normalizeKinds(args.appliesTo)
  const self = await selfEntity()
  return db.transaction(async (tx) => {
    await lockLegacyEntity(tx, self.id)
    const row = pick(await livePreferences(self.id, tx), args.preference)
    if ('action' in row) return row
    await raceWindow.afterRead?.()
    // Re-checked in the write itself: the retirement sweep and move_facts do
    // not take this lock, and a tag reported on a row that just stopped being
    // a live preference would be a rule rules_for never returns.
    const written = await tx
      .update(observations)
      .set({ appliesTo: kinds })
      .where(and(eq(observations.id, row.id), stillLivePreference(self.id)))
      .returning({ id: observations.id })
    if (!written.length) return { action: 'not_found', ref: args.preference }
    return { action: 'ok', id: row.id, statement: row.statement, appliesTo: kinds }
  })
}

/**
 * Fold rewordings of one preference into the row that is kept.
 *
 * Each rewording was a separate sighting of the same trait, so the keeper
 * takes their counts, the confidence that many sightings earn (never less than
 * it already had), and their kinds. The folded rows are retired pointing at
 * the keeper. All or nothing: an id that does not resolve changes no row.
 *
 * `restore` on a folded row brings its text back but does NOT take its count
 * back out of the keeper. Merge only what says the same thing.
 */
export async function mergePreferences(args: { keep: string; fold: string[] }): Promise<
  LookupResult<{
    id: string; statement: string; confidence: number; observations: number; appliesTo: string[]
    folded: { id: string; statement: string; observations: number }[]
  }> | { action: 'invalid'; reason: string }
> {
  const self = await selfEntity()
  try {
   return await db.transaction(async (tx) => {
    await lockLegacyEntity(tx, self.id)
    const existing = await livePreferences(self.id, tx)
    const keep = pick(existing, args.keep)
    if ('action' in keep) return keep
    const fold: Row[] = []
    for (const ref of args.fold) {
      const row = pick(existing, ref)
      if ('action' in row) return row
      if (row.id === keep.id) return { action: 'invalid', reason: 'A preference cannot be folded into itself.' }
      if (!fold.some((f) => f.id === row.id)) fold.push(row)
    }
    if (!fold.length) return { action: 'invalid', reason: 'Nothing to fold.' }

    const total = keep.observationCount + fold.reduce((n, f) => n + f.observationCount, 0)
    const earned = Math.min(CONFIDENCE_CEILING, INITIAL_CONFIDENCE + REINFORCEMENT_STEP * (total - 1))
    const confidence = Math.max(keep.confidence, ...fold.map((f) => f.confidence), earned)
    const appliesTo = [...new Set([keep, ...fold].flatMap((r) => r.appliesTo))].sort()
    const now = new Date()
    await raceWindow.afterRead?.()
    // Every write re-checks the row and the whole merge rolls back if any
    // row changed under it. move_facts and the retirement sweep do not take
    // this lock, so a folded row can be moved to another entity, or retired,
    // between the read above and here; retiring it anyway would delete a fact
    // from wherever it went and credit the keeper with evidence it lost.
    const folded = await tx
      .update(observations)
      .set({ invalidatedAt: now, validTo: now, invalidatedBy: keep.id })
      .where(and(inArray(observations.id, fold.map((f) => f.id)), stillLivePreference(self.id)))
      .returning({ id: observations.id })
    const kept = await tx
      .update(observations)
      .set({ observationCount: total, confidence, appliesTo })
      .where(and(eq(observations.id, keep.id), stillLivePreference(self.id), eq(observations.observationCount, keep.observationCount)))
      .returning({ id: observations.id })
    if (folded.length !== fold.length || !kept.length) throw new MergeRaced()
    return {
      action: 'ok', id: keep.id, statement: keep.statement, confidence, observations: total, appliesTo,
      folded: fold.map((f) => ({ id: f.id, statement: f.statement, observations: f.observationCount })),
    }
   })
  } catch (e) {
    if (e instanceof MergeRaced) {
      return { action: 'invalid', reason: 'One of these preferences changed while the merge ran. Read them again and retry.' }
    }
    throw e
  }
}

/**
 * Default size of a `how_i_work` answer.
 *
 * This used to return EVERY live preference, which is fine at twenty and
 * useless at three hundred: measured 2026-08-29, the set had reached 281
 * statements / ~15k tokens, all but eight of them at the 0.55 floor because
 * incident-specific phrasing never re-observes and so never strengthens. An
 * unranked wall that large is read as noise no matter how good the ordering is.
 *
 * Capping is the honest half of the fix (the other half is writing preferences
 * general enough to reinforce). Ordering is by confidence, so the cap keeps
 * what repetition has actually earned and drops the long tail of one-offs.
 *
 * Confidence stops at the ceiling after five sightings, so the strongest
 * preferences all tie. The tie breaks on how often each was seen. It used to
 * break on newest first, which cut the oldest and most reinforced: measured
 * 2026-12-04, 43 preferences sat at the ceiling and the three dropped included
 * one seen 81 times.
 */
const DEFAULT_STYLE_LIMIT = 40

/** What the owner is currently believed to want, strongest first. */
export async function workingStyle(
  limit: number = DEFAULT_STYLE_LIMIT,
): Promise<
  { id: string; statement: string; confidence: number; observations: number; since: Date }[]
> {
  // Reading preferences must not create an owner entity on a fresh store.
  const self = await findSelfEntity()
  if (!self) return []
  const rows = await db
    .select()
    .from(observations)
    .where(
      and(
        eq(observations.entityId, self.id),
        eq(observations.category, 'preference'),
        isNull(observations.invalidatedAt),
      ),
    )
    .orderBy(sql`${observations.confidence} desc, ${observations.observationCount} desc, ${observations.validFrom} desc`)
    .limit(limit)

  return rows.map((r) => ({
    id: r.id,
    statement: r.statement,
    confidence: r.confidence,
    observations: r.observationCount,
    since: r.validFrom,
  }))
}


/**
 * How long a preference may sit at one observation before it is retired.
 *
 * Measured 2026-11-21: 639 live preferences, 40 of them visible in
 * `how_i_work`, growing by 60 to 80 a week. A preference outside the visible
 * set can only be reinforced by a near-verbatim restatement, which almost never
 * happens, so one that was noted once and not seen again in six weeks is an
 * incident, not a way of working. Retiring it is `forget`: the row is kept and
 * `restore` brings it back.
 *
 * A preference tagged with a kind of action is exempt. `rules_for` serves it
 * every time that action comes up, and a rule that is being followed draws no
 * new correction, so for these silence means it is working, not that it was
 * a one-off.
 */
const STALE_PREFERENCE_DAYS = 45

/**
 * Retire the owner's preferences that were observed exactly once, still sit at
 * the starting confidence, and are older than the window. Anything reinforced,
 * or written above the starting confidence, is left alone.
 */
export async function retireStalePreferences(
  now = new Date(),
): Promise<{ id: string; statement: string }[]> {
  const self = await findSelfEntity()
  if (!self) return []
  const cutoff = new Date(now.getTime() - STALE_PREFERENCE_DAYS * 86_400_000)
  return db
    .update(observations)
    .set({ invalidatedAt: now, validTo: now })
    .where(
      and(
        eq(observations.entityId, self.id),
        eq(observations.category, 'preference'),
        isNull(observations.invalidatedAt),
        eq(observations.observationCount, 1),
        sql`${observations.appliesTo} = '{}'`,
        // `real` stores 0.55 inexactly, so compare with headroom below the
        // first reinforcement (0.67).
        lt(observations.confidence, INITIAL_CONFIDENCE + 0.01),
        lt(observations.createdAt, cutoff),
      ),
    )
    .returning({ id: observations.id, statement: observations.statement })
}

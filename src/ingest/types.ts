/**
 * One connector per source. Connectors talk to their vendor and nothing else:
 * they do not interpret, and they NEVER call an LLM. Adding a source later is
 * one new file satisfying this interface.
 *
 * Credential note: the worker runs headless on a schedule, so every
 * connector authenticates with a server-side credential the worker holds — a
 * stored refresh token or API token. An interactively-authenticated MCP
 * connection is absent in a cron run and cannot be the ingestion path.
 */
import type { NewEpisode, Source } from '../store/schema.ts'

/**
 * What one pass over a source found.
 *
 * Deletions need a channel of their own. A provider reports a deleted calendar
 * event as a tombstone carrying an id and a status and nothing else — no start
 * time, so there is no `occurredAt` and it cannot be expressed as an episode at
 * all. Dropping it (which is what happened before this existed) left the last
 * good version of the event in the table with its original future start, so a
 * meeting cancelled in Google kept appearing in `upcoming` and `brief`
 * indefinitely.
 */
export interface SyncBatch {
  episodes: NewEpisode[]
  /**
   * `sourceRef`s the provider says are gone. The matching episode is marked
   * cancelled in place rather than deleted, so its provenance survives and a
   * fact derived from it still points at something.
   *
   * A ref we never stored is simply not found; connectors do not have to check.
   */
  cancelled: string[]
}

export interface Connector {
  readonly source: Source
  /**
   * Return every episode from this source at or after `since`, plus whatever
   * the provider reports as deleted in that window.
   * Must be idempotent: re-running with the same `since` produces rows that
   * upsert cleanly on (source, sourceRef) rather than duplicating.
   */
  sync(since: Date): Promise<SyncBatch>
}

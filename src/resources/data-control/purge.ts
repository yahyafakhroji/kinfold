// Purge: delete what a target names, everywhere it lives. One transaction
// under secure_delete removes the rows, drops findings that pointed at them,
// deletes injections left pointing at nothing (and trims purged ids from the
// rest), merges the FTS index so deleted terms leave its pages, and rebuilds
// the packs of every project that lost a row. After commit, incremental
// vacuum returns the freed pages and a TRUNCATE checkpoint empties the WAL,
// which still held copies of the old pages. A purged event that the spool set
// aside in quarantine loses that file too, and so does an event set aside
// there and never stored, when its session, its agent or its time is what the
// target names. A dry run counts and changes nothing. Logs carry the target kind, numeric ids, counts and durations.

import { rebuildProjectPacks } from '../context/packs'
import { entrySession, entryTime, quarantinedEvents, removeSpoolEntry } from '../spool/spool'
import type { Database } from '../sqlite/types'
import {
  type PurgeCounts,
  type PurgeScope,
  type PurgeTarget,
  affectedProjects,
  countScope,
  deleteScope,
  optimizeFts,
  purgedObservationIds,
  scopeFor,
} from '../store/purge-store'

export interface ScrubResult {
  freedPages: number
  /** False when a reader kept the WAL from being emptied; the next checkpoint finishes it. */
  walTruncated: boolean
}

export interface PurgeReport {
  dryRun: boolean
  target: PurgeTarget['kind']
  /** Rows per table, and `setAside`: files in the spool's quarantine. */
  counts: PurgeCounts & { setAside: number }
  packsRebuilt: number
  scrub: ScrubResult | null
  ms: number
}

export interface PurgeOptions {
  dryRun: boolean
  now: () => number
  /**
   * Leaves the FTS merge and the scrub to the caller: retention purges in
   * batches and does both once at the end (optimizeFts, scrub), not once per batch.
   */
  deferCleanup?: boolean
  /** The capture spool: a purged event that was also set aside in its quarantine goes from there too. */
  spoolDir?: string
}

/** Purged text must be overwritten, not just unlinked; refuse to run on a connection without it. */
export function ensureSecureDelete(db: Database): void {
  db.run('PRAGMA secure_delete = ON')
  const row = db.query<{ secure_delete: number }, []>('PRAGMA secure_delete').get()
  if (row?.secure_delete !== 1) throw new Error('secure_delete could not be enabled on this connection')
}

/** Returns freed pages to the OS and empties the WAL. Runs outside any transaction. */
export function scrub(db: Database): ScrubResult {
  const freeBefore = db.query<{ freelist_count: number }, []>('PRAGMA freelist_count').get()?.freelist_count ?? 0
  db.query('PRAGMA incremental_vacuum').all()
  const freeAfter = db.query<{ freelist_count: number }, []>('PRAGMA freelist_count').get()?.freelist_count ?? 0
  const checkpoint = db.query<{ busy: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get()
  return { freedPages: freeBefore - freeAfter, walTruncated: checkpoint?.busy === 0 }
}

function removed(counts: PurgeCounts): number {
  return Object.values(counts).reduce((sum, n) => sum + n, 0)
}

/** The quarantine files of the events a condition names. Few files wait there, so they are looked up among the events, not the other way round. */
export function quarantinedWhere(db: Database, where: string, params: Record<string, string | number>, spoolDir: string): string[] {
  const held = quarantinedEvents(spoolDir)
  if (held.size === 0) return []
  return db.query<{ id: string }, Record<string, string | number>>(
    `SELECT event_id AS id FROM events WHERE (${where}) AND event_id IN (SELECT value FROM json_each($held))`,
  ).all({ ...params, held: JSON.stringify([...held.keys()]) }).map((row) => held.get(row.id)!)
}

/** Quarantine files the target names by what they hold: no row says so, since an event set aside may never have been stored. */
function quarantinedBy(db: Database, target: PurgeTarget, scope: PurgeScope, spoolDir: string): string[] {
  if (target.kind !== 'session' && target.kind !== 'project' && target.kind !== 'host' && target.kind !== 'range') return []
  const held = [...quarantinedEvents(spoolDir).values()]
  if (held.length === 0) return []
  const session = db.query<{ found: number }, Record<string, string | number>>(
    `SELECT 1 AS found FROM sessions WHERE host = $entryHost AND host_session_id = $entrySession AND (${scope.where.sessions})`,
  )
  return held.filter((path) => {
    // Its own time decides: a session inside the range can have had a later event set aside.
    if (target.kind === 'range') return entryTime(path) >= (target.after ?? Number.MIN_SAFE_INTEGER) && entryTime(path) < target.before
    const named = entrySession(path)
    if (named === null) return false
    if (target.kind === 'host' && named.host === target.host) return true
    return session.get({ ...scope.params, entryHost: named.host, entrySession: named.hostSessionId }) !== null
  })
}

export function purge(db: Database, target: PurgeTarget, options: PurgeOptions): PurgeReport {
  const startedAt = Date.now()
  const scope = scopeFor(target)
  if (!options.dryRun) ensureSecureDelete(db)
  const outcome = db.transaction(() => {
    const ids = purgedObservationIds(db, scope)
    const setAside = options.spoolDir === undefined
      ? new Set<string>()
      : new Set([...quarantinedWhere(db, scope.where.events, scope.params, options.spoolDir), ...quarantinedBy(db, target, scope, options.spoolDir)])
    if (options.dryRun) return { counts: { ...countScope(db, scope, ids), setAside: setAside.size }, packsRebuilt: 0 }
    const projects = affectedProjects(db, scope)
    const counts = deleteScope(db, scope, ids)
    if (ids.length > 0 && options.deferCleanup !== true) optimizeFts(db)
    const now = options.now()
    const packsRebuilt = removed(counts) === 0 ? 0 : projects.reduce((sum, key) => sum + rebuildProjectPacks(db, key, now), 0)
    // Last, and before the commit: a file that cannot be deleted fails the purge, and the rows that name it stay to try again.
    for (const path of setAside) removeSpoolEntry(path)
    return { counts: { ...counts, setAside: setAside.size }, packsRebuilt }
  })()
  const scrubbed = options.dryRun || options.deferCleanup === true || removed(outcome.counts) === 0 ? null : scrub(db)
  return { dryRun: options.dryRun, target: target.kind, ...outcome, scrub: scrubbed, ms: Date.now() - startedAt }
}

/** Numeric ids only: a project key is a path or remote slug and a host is free text, so neither is logged. */
function targetLabel(target: PurgeTarget): string {
  if (target.kind === 'observation' || target.kind === 'session' || target.kind === 'prompt' || target.kind === 'summary') return `${target.kind}=${target.id}`
  if (target.kind === 'event') return `event=${target.eventId}`
  if (target.kind === 'expire') return `expire=${target.table}`
  return target.kind
}

export function describePurge(target: PurgeTarget, report: PurgeReport): string {
  const counts = Object.entries(report.counts).filter(([, n]) => n > 0).map(([table, n]) => `${table}=${n}`).join(' ')
  const scrubbed = report.scrub === null ? '' : ` freed_pages=${report.scrub.freedPages} wal_truncated=${report.scrub.walTruncated}`
  return `data purge target=${targetLabel(target)} dry_run=${report.dryRun}${counts !== '' ? ` ${counts}` : ' nothing'} packs=${report.packsRebuilt}${scrubbed} ms=${report.ms}`
}

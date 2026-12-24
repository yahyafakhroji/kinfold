// One read the observer scheduler needs beyond queueStats: when each
// session's oldest pending event was ingested, so a long turn's early events
// can start a batch once they have waited long enough. Pending only:
// a failed event waits for its own retry time, not for this rule.

import type { Database } from '../sqlite/types'

export const OLDEST_PENDING_SQL = `SELECT session_id AS sessionId, min(ingested_at) AS at FROM events
     WHERE observer_state = 'pending' GROUP BY session_id`

/**
 * Holds every column the two tick reads need. Without it each pending event
 * costs its row, and `ingested_at` and `occurred_at` sit after the payload, so
 * a large backlog of long events blocked the daemon's only thread on every
 * tick. IF NOT EXISTS keeps it out of the numbered migrations, so an older
 * build can still open the store.
 */
export function ensurePendingIndex(db: Database): void {
  db.run("CREATE INDEX IF NOT EXISTS events_pending_reads ON events(session_id, occurred_at, ingested_at, kind) WHERE observer_state = 'pending'")
}

/** sessionId -> min(ingested_at) over its pending events. */
export function oldestPendingIngest(db: Database): Map<number, number> {
  const rows = db.query<{ sessionId: number; at: number }, []>(OLDEST_PENDING_SQL).all()
  return new Map(rows.map((row) => [row.sessionId, row.at]))
}

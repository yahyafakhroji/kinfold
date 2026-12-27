// Takes a copy of a store back to how it stood when a prompt was asked, so a
// memory written or replaced afterwards can never count for it. Rows are only
// ever removed, so one copy serves many prompts when they are walked newest
// first. It cannot bring back what was purged or expired since.

import type { Database } from '../../../src/resources/sqlite/types'
import { settleContradictions } from '../../../src/resources/store/observation-links'

export interface Moment {
  /** The prompt's own time. */
  at: number
  sessionId: number
  promptNumber: number
}

type Params = Record<string, string | number>

/** Hides that a row or link made since put in place. */
const HIDDEN_SINCE = `SELECT t.id FROM observations t JOIN observations f ON f.id = t.contradicted_by
  WHERE f.created_at >= $at OR EXISTS (
    SELECT 1 FROM observation_links l WHERE l.from_id = f.id AND l.to_id = t.id AND l.kind IN ('updates', 'contradicts') AND l.created_at >= $at)`

/** Run once on a copy before rewinding it: the deletes below look rows up by time alone. */
export function prepareRewind(db: Database): void {
  db.run('CREATE INDEX IF NOT EXISTS recall_eval_created ON observations(created_at)')
  // Whether a memory's files are gone is known only as of today, so no line carries that note.
  db.run('DELETE FROM observation_code_state')
}

export function rewind(db: Database, moment: Moment): void {
  const { at } = moment
  const run = (sql: string, params: Params): void => void db.query<unknown, Params>(sql).run(params)
  db.transaction(() => {
    const hidden = db.query<{ id: number }, Params>(HIDDEN_SINCE).all({ at }).map((row) => row.id)
    const ids = JSON.stringify(hidden)
    run('UPDATE observations SET contradicted_by = NULL WHERE id IN (SELECT value FROM json_each($ids))', { ids })
    run('UPDATE observations SET pinned_at = NULL WHERE pinned_at >= $at', { at })
    run('DELETE FROM observation_links WHERE created_at >= $at', { at })
    run('DELETE FROM observations WHERE created_at >= $at', { at })
    // Another link, already there at the time, may have hidden the row by itself.
    settleContradictions(db, hidden)
    run('DELETE FROM injections WHERE occurred_at >= $at', { at })
    // An answer to this very prompt, from a device whose clock is behind.
    run("DELETE FROM injections WHERE channel = 'prompt' AND session_id = $sessionId AND prompt_number >= $promptNumber", { sessionId: moment.sessionId, promptNumber: moment.promptNumber })
  })()
}

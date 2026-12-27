// Store side of the code check (src/resources/code-state): the memories to
// check, the marks they get (observation_code_state, v24), and the columns a
// read adds to show them. A mark says something about files and names, never
// that the memory is wrong.

import { isRecord } from '../../system/contract/event'
import type { Database } from '../sqlite/types'
import { rememberedTable } from './observation-links'

/** A cited file that is no longer where the memory says: renamed to `to`, or deleted when that is null. */
export interface MovedFile {
  path: string
  to: string | null
}

export interface CodeMark {
  filesGone: boolean
  /** Null when the names could not be checked: the ones stored before stay. */
  namesGone: readonly string[] | null
  files: readonly MovedFile[]
}

export interface CheckedMemory {
  id: number
  occurredAt: number
  title: string
  facts: string
  files: string
}

/** A read-only reader may meet a store from before v24. */
export const hasCodeState = rememberedTable('observation_code_state')

/** Select-list columns `filesGone` and `namesGone` for `<alias>`; both null for a memory without a mark. */
export function codeStateColumns(db: Database, alias: string): string {
  if (!hasCodeState(db)) return 'NULL AS filesGone, NULL AS namesGone'
  const read = (column: string): string => `(SELECT c.${column} FROM observation_code_state c WHERE c.observation_id = ${alias}.id)`
  return `${read('files_gone')} AS filesGone, ${read('names_gone')} AS namesGone`
}

/** Select-list column `movedFiles` for `<alias>`; null for a memory without a mark. */
export function movedFilesColumn(db: Database, alias: string): string {
  return hasCodeState(db) ? `(SELECT c.files FROM observation_code_state c WHERE c.observation_id = ${alias}.id) AS movedFiles` : 'NULL AS movedFiles'
}

/** The column's value as written by saveCodeMarks; empty for null or anything else. */
export function movedFileList(json: string | null): MovedFile[] {
  try {
    const value: unknown = JSON.parse(json ?? '[]')
    if (!Array.isArray(value)) return []
    return value.filter((item): item is MovedFile => isRecord(item) && typeof item.path === 'string' && (item.to === null || typeof item.to === 'string'))
  } catch {
    return []
  }
}

/** Projects with a session since `since`, the latest first. */
export function recentProjects(db: Database, since: number): string[] {
  return db.query<{ key: string }, { since: number }>(
    'SELECT project_key AS key FROM sessions GROUP BY project_key HAVING max(last_event_at) >= $since ORDER BY max(last_event_at) DESC',
  ).all({ since }).map((row) => row.key)
}

/** The folders the project's latest sessions ran in, newest first, each once. */
export function sessionFolders(db: Database, projectKey: string, limit: number): string[] {
  return db.query<{ cwd: string }, { projectKey: string; limit: number }>(
    'SELECT cwd FROM sessions WHERE project_key = $projectKey GROUP BY cwd ORDER BY max(last_event_at) DESC LIMIT $limit',
  ).all({ projectKey, limit }).map((row) => row.cwd)
}

/** The project's newest memories that cite a file. */
export function memoriesWithFiles(db: Database, projectKey: string, limit: number): CheckedMemory[] {
  return db.query<CheckedMemory, { projectKey: string; limit: number }>(
    `SELECT id, occurred_at AS occurredAt, title, facts, files FROM observations
     WHERE project_key = $projectKey AND files <> '[]' ORDER BY occurred_at DESC, id DESC LIMIT $limit`,
  ).all({ projectKey, limit })
}

interface StoredMark {
  id: number
  filesGone: number
  namesGone: string
  files: string
}

/**
 * Makes the marks of the checked memories match `marks`, writing only what
 * differs. A memory purged or rewritten while git ran gets none: its text must
 * still be the text that was checked. A mark that says nothing is not stored.
 */
export function saveCodeMarks(db: Database, checked: readonly CheckedMemory[], marks: ReadonlyMap<number, CodeMark>): { marked: number; cleared: number } {
  return db.transaction(() => {
    const stored = new Map(db.query<StoredMark, { ids: string }>(
      `SELECT observation_id AS id, files_gone AS filesGone, names_gone AS namesGone, files FROM observation_code_state
       WHERE observation_id IN (SELECT value FROM json_each($ids))`,
    ).all({ ids: JSON.stringify(checked.map((memory) => memory.id)) }).map((row) => [row.id, row]))
    const insert = db.query<{ id: number }, Record<string, string | number>>(
      `INSERT OR REPLACE INTO observation_code_state (observation_id, files_gone, names_gone, files)
       SELECT id, $filesGone, $namesGone, $files FROM observations WHERE id = $id AND title = $title AND facts = $facts AND files = $cited RETURNING observation_id AS id`,
    )
    const remove = db.query('DELETE FROM observation_code_state WHERE observation_id = $id')
    let marked = 0
    let cleared = 0
    for (const memory of checked) {
      const mark = marks.get(memory.id)
      const old = stored.get(memory.id)
      const row = mark && { filesGone: mark.filesGone ? 1 : 0, namesGone: mark.namesGone === null ? old?.namesGone ?? '[]' : JSON.stringify(mark.namesGone), files: JSON.stringify(mark.files) }
      if (row === undefined || (row.files === '[]' && row.namesGone === '[]')) {
        if (old !== undefined) {
          remove.run({ id: memory.id })
          cleared += 1
        }
        continue
      }
      if (old !== undefined && old.filesGone === row.filesGone && old.namesGone === row.namesGone && old.files === row.files) continue
      marked += insert.all({ ...row, id: memory.id, title: memory.title, facts: memory.facts, cited: memory.files }).length
    }
    return { marked, cleared }
  })()
}

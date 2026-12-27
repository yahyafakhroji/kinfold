// Picks the real prompts to replay: at random across every project and agent,
// from the ones Kinfold could have answered. The order comes from a hash of
// the seed and the prompt's id, so the same seed on the same backup picks the
// same prompts. Only ids and numbers leave this file.

import { createHash } from 'node:crypto'
import type { Database } from '../../../src/resources/sqlite/types'
import { promptHasSecrets, promptSecretRules } from '../../../src/resources/context/prompt-query'
import { searchablePrompt } from '../../../src/resources/context/prompt-text'

/** Up to this many words, such as "yes, merge it", say little about what they need. */
export const SHORT_WORDS = 5
/** Claude Code hands a finished background task's report to its prompt hook in this block. */
const TASK_REPORT = /^\s*<task-notification[\s>]/

export type Half = 'tuning' | 'held back'

export interface PickedPrompt {
  id: number
  at: number
  short: boolean
  half: Half
  /** The prompt asked before it in the same session; null when there is none to show. */
  previousId: number | null
}

export interface LeftOut {
  /** The secret rules found something in the prompt. */
  secret: number
  /** No words to search on, or sent by the agent itself. */
  empty: number
  /** The project held no memory from another session yet. */
  nothingStored: number
}

export interface Picked {
  /** Newest first, the order the replay needs. */
  prompts: PickedPrompt[]
  leftOut: LeftOut
}

interface Row {
  id: number
  at: number
  text: string
  sessionId: number
  promptNumber: number
  project: string
}

/** A stable order that depends on nothing but the seed and the values. */
export const orderOf = (...parts: readonly (string | number)[]): string => createHash('sha256').update(parts.join(':')).digest('hex')

export function shuffled<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  return items.map((item) => ({ item, key: keyOf(item) })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map(({ item }) => item)
}

// Prompts taken over from another memory tool were never asked of Kinfold.
const CANDIDATES = `SELECT id FROM prompts WHERE text_expired_at IS NULL
  AND id NOT IN (SELECT row_id FROM imported_rows WHERE kind = 'prompt' AND row_id IS NOT NULL)`

const PROMPT = `SELECT p.id, p.occurred_at AS at, p.text, p.session_id AS sessionId, p.prompt_number AS promptNumber, s.project_key AS project
  FROM prompts p JOIN sessions s ON s.id = p.session_id WHERE p.id = $id`

const HAD_MEMORY = `SELECT 1 AS one FROM observations WHERE project_key = $project AND created_at < $at
  AND (session_id IS NULL OR session_id <> $sessionId) LIMIT 1`

const PREVIOUS = `SELECT id, text FROM prompts WHERE session_id = $sessionId AND prompt_number < $promptNumber AND text_expired_at IS NULL
  ORDER BY prompt_number DESC LIMIT 1`

function reasonOut(db: Database, row: Row): keyof LeftOut | null {
  if (searchablePrompt(row.text) === '' || TASK_REPORT.test(row.text)) return 'empty'
  if (db.query<unknown, Record<string, string | number>>(HAD_MEMORY).get({ project: row.project, at: row.at, sessionId: row.sessionId }) === null) return 'nothingStored'
  return holdsSecret(row.text) ? 'secret' : null
}

/** The whole text, a stretch at a time: the prompt guard itself reads only what Kinfold would search. */
export function holdsSecret(text: string): boolean {
  const STRETCH = 2_000
  const OVERLAP = 200
  for (let from = 0; from < text.length; from += STRETCH - OVERLAP) if (promptSecretRules(text.slice(from, from + STRETCH)).length > 0) return true
  return promptHasSecrets(searchablePrompt(text))
}

function previousOf(db: Database, row: Row): number | null {
  const previous = db.query<{ id: number; text: string }, Record<string, number>>(PREVIOUS).get({ sessionId: row.sessionId, promptNumber: row.promptNumber })
  return previous === null || holdsSecret(previous.text) ? null : previous.id
}

export function isShort(text: string): boolean {
  return searchablePrompt(text).split(/\s+/).filter((word) => word !== '').length <= SHORT_WORDS
}

export function pickPrompts(db: Database, options: { count: number; seed: string }): Picked {
  const order = shuffled(db.query<{ id: number }, []>(CANDIDATES).all().map((row) => row.id), (id) => orderOf(options.seed, id))
  const leftOut: LeftOut = { secret: 0, empty: 0, nothingStored: 0 }
  const prompts: PickedPrompt[] = []
  for (const id of order) {
    if (prompts.length === options.count) break
    const row = db.query<Row, { id: number }>(PROMPT).get({ id })!
    const reason = reasonOut(db, row)
    if (reason !== null) {
      leftOut[reason] += 1
      continue
    }
    prompts.push({ id, at: row.at, short: isShort(row.text), half: prompts.length % 2 === 0 ? 'tuning' : 'held back', previousId: previousOf(db, row) })
  }
  return { prompts: prompts.sort((a, b) => b.at - a.at || b.id - a.id), leftOut }
}

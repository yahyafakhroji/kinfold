// Memories the user writes: add one, correct one, undo a correction. A
// correction never edits the old memory: it is a new row with a `contradicts`
// link, so the old one is hidden the way any replaced memory is, and undo is a
// purge of the correction, which brings back what it hid. An agent's later
// memory cannot replace the user's (observation-links.ts holds that rule).
// The text passes the redaction rules first, like everything that is stored.

import { createHash } from 'node:crypto'
import { USER_HOST, writtenByUserSql } from '../../system/user-author'
import { rebuildProjectPacks } from '../context/packs'
import { MAX_TITLE_CHARS } from '../context/pack'
import type { Parsed } from '../context/types'
import type { ObservationType } from '../observer/types'
import { type MarkerKey, redactText } from '../redaction/redact'
import type { Database } from '../sqlite/types'
import { recordActivity } from '../store/activity-store'
import { insertLinks, observationIdByHash, settleContradictions } from '../store/observation-links'
import { insertObservation } from '../store/observer-store'
import { purge } from './purge'

/** What an agent can read back of one memory (MAX_NARRATIVE_CHARS in the MCP server). */
export const MAX_MEMORY_CHARS = 4_000
const REMEMBERED_TYPE: ObservationType = 'decision'
/** Counted by the redactor but left in the text. */
const FLAGGED_ONLY = 'high_entropy_flagged'

export interface UserMemoryDeps extends MarkerKey {
  now: () => number
}

export interface Remembered {
  id: number
  /** The same text was already there, so nothing was added. */
  already: boolean
  /** Secrets replaced by a marker before the text was stored. */
  hidden: number
}

type Refused = { ok: false; status: 404 | 409; error: string }
export type CorrectOutcome = { ok: true; id: number; replaced: number; hidden: number; projectKey: string } | Refused
export type UndoOutcome = { ok: true; removed: number; restored: number } | Refused

export function parseMemoryText(value: unknown): Parsed<string> {
  if (typeof value !== 'string' || value.trim() === '') return { ok: false, error: 'text must be the memory in words' }
  const text = value.trim()
  return text.length <= MAX_MEMORY_CHARS ? { ok: true, value: text } : { ok: false, error: `text must be at most ${MAX_MEMORY_CHARS} characters` }
}

/** One line for lists and packs, cut between words and never inside a redaction marker. */
function titleOf(text: string): string {
  const flat = text.replace(/\s+/g, ' ')
  if (flat.length <= MAX_TITLE_CHARS) return flat
  const cut = flat.slice(0, MAX_TITLE_CHARS - 1).replace(/<redacted[^>]*$/, '')
  const space = cut.lastIndexOf(' ')
  return `${(space > MAX_TITLE_CHARS / 2 ? cut.slice(0, space) : cut).trimEnd()}…`
}

const hashOf = (parts: readonly string[]): string => createHash('sha256').update(JSON.stringify([USER_HOST, ...parts])).digest('hex')

function clean(text: string, deps: UserMemoryDeps): { text: string; hidden: number } {
  const redacted = redactText(text, 'narrative', deps)
  return { text: redacted.value, hidden: redacted.notes.filter((note) => note.rule !== FLAGGED_ONLY).reduce((sum, note) => sum + note.count, 0) }
}

function store(db: Database, row: { projectKey: string; type: string; text: string; contentHash: string; occurredAt: number; now: number }): number {
  const title = titleOf(row.text)
  insertObservation(db, {
    projectKey: row.projectKey, sessionId: null, host: USER_HOST, promptNumber: null, type: row.type as ObservationType,
    title, narrative: title === row.text ? '' : row.text, facts: '[]', files: '[]', evidence: 'user-stated', sourceEventIds: '[]',
    observerModel: null, contentHash: row.contentHash, occurredAt: row.occurredAt, createdAt: row.now,
  })
  const id = observationIdByHash(db, row.projectKey, row.contentHash)
  if (id === null) throw new Error('the memory was not stored')
  recordActivity(db, { kind: 'save', at: row.now, host: USER_HOST, projectKey: row.projectKey, count: 1 })
  return id
}

/** The project must exist; the caller creates one for a folder Kinfold has not seen. */
export function rememberText(db: Database, projectKey: string, text: string, deps: UserMemoryDeps): Remembered {
  const cleaned = clean(text, deps)
  const now = deps.now()
  return db.transaction(() => {
    const contentHash = hashOf([cleaned.text])
    const known = observationIdByHash(db, projectKey, contentHash)
    if (known !== null && hiddenBy(db, known) === null) return { id: known, already: true, hidden: cleaned.hidden }
    // Said again after it was corrected: a new memory, since the first stays behind its correction.
    const id = store(db, { projectKey, type: REMEMBERED_TYPE, text: cleaned.text, contentHash: known === null ? contentHash : hashOf([cleaned.text, String(now)]), occurredAt: now, now })
    rebuildProjectPacks(db, projectKey, now)
    return { id, already: false, hidden: cleaned.hidden }
  })()
}

interface Target {
  projectKey: string
  type: string
  occurredAt: number
  hiddenBy: number | null
}

const targetOf = (db: Database, id: number): Target | null =>
  db.query<Target, { id: number }>('SELECT project_key AS projectKey, type, occurred_at AS occurredAt, contradicted_by AS hiddenBy FROM observations WHERE id = $id').get({ id })
const hiddenBy = (db: Database, id: number): number | null => targetOf(db, id)?.hiddenBy ?? null
const missing = (id: number): Refused => ({ ok: false, status: 404, error: `no memory #${id}` })
const refused = (error: string): Refused => ({ ok: false, status: 409, error })

export function correctMemory(db: Database, id: number, text: string, deps: UserMemoryDeps): CorrectOutcome {
  const cleaned = clean(text, deps)
  const now = deps.now()
  return db.transaction((): CorrectOutcome => {
    const target = targetOf(db, id)
    if (target === null) return missing(id)
    if (target.hiddenBy !== null) return refused(`#${id} is already replaced by #${target.hiddenBy}; correct #${target.hiddenBy} instead`)
    const { projectKey, type } = target
    // A newer memory only replaces one that is not newer still, so a target from a clock that ran ahead sets the time.
    const occurredAt = Math.max(now, target.occurredAt)
    const corrected = store(db, { projectKey, type, text: cleaned.text, contentHash: hashOf([cleaned.text, `corrects ${id}`, String(now)]), occurredAt, now })
    insertLinks(db, corrected, [{ kind: 'contradicts', observationId: id }], now)
    if (settleContradictions(db, [id]) !== 1) throw new Error('the correction did not replace the memory')
    // The old memory keeps its own mark, so undo gives the pin back (pins.ts).
    db.query('UPDATE observations SET pinned_at = (SELECT pinned_at FROM observations WHERE id = $id) WHERE id = $corrected').run({ id, corrected })
    rebuildProjectPacks(db, projectKey, now)
    return { ok: true, id: corrected, replaced: id, hidden: cleaned.hidden, projectKey }
  })()
}

/** The correction `id` names, as the memory it hides or as itself; null when there is none. */
function correctionOf(db: Database, id: number): { correction: number; replaced: number } | null {
  const pair = (where: string) => db.query<{ correction: number; replaced: number }, { id: number }>(
    `SELECT c.id AS correction, t.id AS replaced FROM observations t JOIN observations c ON c.id = t.contradicted_by WHERE ${where} AND ${writtenByUserSql('c')}`,
  ).get({ id })
  return pair('t.id = $id') ?? pair('c.id = $id')
}

/** Ends with a checkpoint, as every purge does, so the daemon runs it through `exclusive`. */
export function undoCorrection(db: Database, id: number, deps: Pick<UserMemoryDeps, 'now'>): UndoOutcome {
  if (targetOf(db, id) === null) return missing(id)
  const found = correctionOf(db, id)
  if (found === null) return refused(`#${id} is not a correction`)
  const { correction, replaced } = found
  const later = hiddenBy(db, correction)
  if (later !== null) return refused(`#${correction} was corrected again by #${later}; undo #${later} first`)
  purge(db, { kind: 'observation', id: correction }, { dryRun: false, now: deps.now })
  return { ok: true, removed: correction, restored: replaced }
}

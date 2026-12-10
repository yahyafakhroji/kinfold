// The apply step of `kinfold import claude-mem`: writes the claude-mem
// history into a Kinfold store under the reviewed mapping. Only into a store
// with no memory of its own, or one an earlier run of this import wrote, so
// a run cut short is run again and continues: sessions, prompts, summaries
// and observations each land on a key that makes a second write a no-op.
// Writes go in transactions of `batch` rows, so a kill loses one batch at
// most. Every imported prompt, observation and summary waits for the secret
// scanner (scanned_version 0); vectors are left to the daemon's indexer.

import { mapType } from './types-map'
import { type ClaudeMem, type CmCounts, type CmSession, type CmSummary, STAND_IN_PREFIX } from './read'
import type { Mapping, MappingEntry } from './plan'
import { observationHash } from '../observer/write'
import { RULES_VERSION } from '../redaction/rules'
import type { Database } from '../sqlite/types'
import { insertObservation } from '../store/observer-store'
import { LOCAL_DEVICE, latestPromptNumber, upsertProject, upsertSession } from '../store/writes'

export const DEFAULT_BATCH = 1_000
export const IMPORT_OBSERVER_MODEL = 'claude-mem'

export type Counts = CmCounts

export interface ApplyReport {
  read: Counts
  imported: Counts
  duplicates: Counts
  skipped: Array<{ table: string; reason: string; count: number }>
  byProject: Array<{ key: string; observations: number }>
}

export interface ApplyOptions {
  now: number
  batch?: number
  /** Called after each committed batch with the rows done so far in that table. */
  progress?: (done: number, table: string) => void
}

export class ImportRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImportRefused'
  }
}

interface WrittenSession {
  id: number
  host: string
  projectKey: string
}

const zero = (): Counts => ({ sessions: 0, prompts: 0, observations: 0, summaries: 0 })
const blank = (text: string | null | undefined): boolean => text === null || text === undefined || text.trim() === ''

function firstLine(text: string): string {
  return text.split('\n').map((line) => line.trim()).find((line) => line !== '') ?? ''
}

/** Sessions in the store that neither this database nor an earlier run of the import wrote. */
function foreignSessions(db: Database, mem: ClaudeMem): number {
  const ours = new Set(mem.sessions().map((session) => `${session.host}\0${session.hostSessionId}`))
  return db.query<{ host: string; id: string }, []>('SELECT host, host_session_id AS id FROM sessions').all()
    .filter((row) => !row.id.startsWith(STAND_IN_PREFIX) && !ours.has(`${row.host}\0${row.id}`)).length
}

export function applyMapping(db: Database, mem: ClaudeMem, mapping: Mapping, opts: ApplyOptions): ApplyReport {
  const foreign = foreignSessions(db, mem)
  if (foreign > 0) {
    throw new ImportRefused(`the store already holds ${foreign} session${foreign === 1 ? '' : 's'} this import did not write; import only into an emptied store`)
  }
  const size = Math.max(1, opts.batch ?? DEFAULT_BATCH)
  const read = zero()
  const imported = zero()
  const duplicates = zero()
  const skipped = new Map<string, number>()
  const skip = (table: keyof Counts, reason: string): void => {
    const key = `${table}\0${reason}`
    skipped.set(key, (skipped.get(key) ?? 0) + 1)
  }

  const inBatches = <T>(table: keyof Counts, rows: Iterable<T>, write: (row: T) => void): void => {
    let chunk: T[] = []
    let done = 0
    const flush = (): void => {
      if (chunk.length === 0) return
      const rowsNow = chunk
      db.transaction(() => {
        for (const row of rowsNow) write(row)
      })()
      done += rowsNow.length
      chunk = []
      opts.progress?.(done, table)
    }
    for (const row of rows) {
      read[table] += 1
      chunk.push(row)
      if (chunk.length >= size) flush()
    }
    flush()
  }

  const entries = new Map<string, MappingEntry>(mapping.projects.map((entry) => [entry.name, entry]))
  const live = (name: string): MappingEntry | null => {
    const entry = entries.get(name)
    return entry === undefined || entry.skip ? null : entry
  }

  // Projects: one per mapped key, the claude-mem names kept as aliases, held out of the daemon's automatic merging.
  db.transaction(() => {
    const byKey = new Map<string, MappingEntry[]>()
    for (const entry of mapping.projects) if (!entry.skip) byKey.set(entry.into.key, [...(byKey.get(entry.into.key) ?? []), entry])
    for (const [key, group] of byKey) {
      const first = group[0]!
      upsertProject(db, { key, kind: first.into.kind, displayName: first.into.displayName }, opts.now)
      const stored = db.query<{ aliases: string }, [string]>('SELECT aliases FROM projects WHERE key = ?').get(key)
      let aliases: unknown = []
      try {
        aliases = JSON.parse(stored?.aliases ?? '[]')
      } catch {
        aliases = []
      }
      const names = new Set([...(Array.isArray(aliases) ? aliases.filter((a): a is string => typeof a === 'string') : []), ...group.map((entry) => entry.name)])
      const root = group.map((entry) => entry.into.rootCommit).find((value) => value !== null) ?? null
      db.query('UPDATE projects SET aliases = $aliases, merge_held = 1, root_commit = coalesce(root_commit, $root) WHERE key = $key')
        .run({ key, aliases: JSON.stringify([...names].sort()), root })
    }
  })()

  const byMemory = new Map<string, WrittenSession>()
  const byContent = new Map<string, WrittenSession>()
  const findSession = db.query<{ id: number }, [string, string]>('SELECT id FROM sessions WHERE host = ? AND host_session_id = ?')
  const touchSession = db.query('UPDATE sessions SET last_event_at = max(last_event_at, $lastAt), ended_at = coalesce(ended_at, $endedAt) WHERE id = $id')
  inBatches('sessions', mem.sessions(), (session: CmSession) => {
    const entry = live(session.project)
    if (entry === null) return skip('sessions', 'project skipped in the mapping')
    const existing = findSession.get(session.host, session.hostSessionId)
    let id: number
    if (existing !== null) {
      id = existing.id
      duplicates.sessions += 1
    } else {
      id = upsertSession(db, { host: session.host, hostSessionId: session.hostSessionId, projectKey: entry.into.key, cwd: session.cwd, occurredAt: session.startedAt, device: LOCAL_DEVICE })
      touchSession.run({ id, lastAt: session.lastAt, endedAt: session.endedAt })
      imported.sessions += 1
    }
    const written = { id, host: session.host, projectKey: entry.into.key }
    if (session.memorySessionId !== '') byMemory.set(session.memorySessionId, written)
    if (session.contentSessionId !== '') byContent.set(session.contentSessionId, written)
  })

  const insertPrompt = db.query(
    `INSERT INTO prompts (session_id, prompt_number, text, occurred_at, rules_version, scanned_version)
     VALUES ($sessionId, $promptNumber, $text, $occurredAt, $rulesVersion, 0)
     ON CONFLICT (session_id, prompt_number) DO NOTHING`,
  )
  inBatches('prompts', mem.prompts(), (prompt) => {
    const session = byContent.get(prompt.contentSessionId)
    if (session === undefined) return skip('prompts', 'session not imported')
    const added = insertPrompt.run({ sessionId: session.id, promptNumber: prompt.promptNumber, text: prompt.text, occurredAt: prompt.occurredAt, rulesVersion: RULES_VERSION }).changes > 0
    if (added) imported.prompts += 1
    else duplicates.prompts += 1
  })

  inBatches('observations', mem.observations(), (row) => {
    const entry = live(row.project)
    if (entry === null) return skip('observations', 'project skipped in the mapping')
    const session = byMemory.get(row.memorySessionId)
    if (session === undefined) return skip('observations', 'session not imported')
    const title = blank(row.title) ? firstLine(row.narrative) : row.title.trim()
    if (title === '') return skip('observations', 'no title and no narrative')
    const narrative = blank(row.subtitle) ? row.narrative : blank(row.narrative) ? row.subtitle : `${row.narrative}\n\n${row.subtitle}`
    const type = mapType(row.type)
    const contentHash = observationHash({ type, title, narrative, facts: row.facts, files: row.files, evidence: { strength: 'interpretation', sourceEventIds: [] }, relations: [] })
    const added = insertObservation(db, {
      projectKey: entry.into.key,
      sessionId: session.id,
      host: session.host,
      promptNumber: row.promptNumber,
      type,
      title,
      narrative,
      facts: JSON.stringify(row.facts),
      files: JSON.stringify(row.files),
      evidence: 'interpretation',
      sourceEventIds: '[]',
      observerModel: row.model ?? IMPORT_OBSERVER_MODEL,
      contentHash,
      occurredAt: row.occurredAt,
      createdAt: row.occurredAt,
    })
    if (added) imported.observations += 1
    else duplicates.observations += 1
  })

  // Summaries: repeats on one (session, prompt) merge here, as upsertSummary merges them in live capture, so each
  // pair is one insert that a re-run finds and leaves alone.
  interface Merged { sessionId: number; promptNumber: number; request: string; learned: string; completed: string; nextSteps: string; revision: number; occurredAt: number }
  const merged = new Map<string, Merged>()
  const lastPrompt = new Map<number, number>()
  const keep = (next: string | null, previous: string): string => (blank(next) ? previous : next!)
  for (const summary of mem.summaries() as Iterable<CmSummary>) {
    read.summaries += 1
    const session = byMemory.get(summary.memorySessionId)
    if (session === undefined) {
      skip('summaries', 'session not imported')
      continue
    }
    let promptNumber = summary.promptNumber
    if (promptNumber === null) {
      if (!lastPrompt.has(session.id)) lastPrompt.set(session.id, latestPromptNumber(db, session.id))
      promptNumber = lastPrompt.get(session.id)!
    }
    const learned = [summary.learned, blank(summary.investigated) ? null : `Investigated: ${summary.investigated!.trim()}`, blank(summary.notes) ? null : `Notes: ${summary.notes!.trim()}`]
      .filter((part): part is string => !blank(part)).join('\n\n')
    const key = `${session.id}:${promptNumber}`
    const previous = merged.get(key)
    if (previous === undefined) {
      merged.set(key, { sessionId: session.id, promptNumber, request: summary.request ?? '', learned, completed: summary.completed ?? '', nextSteps: summary.nextSteps ?? '', revision: 1, occurredAt: summary.occurredAt })
      continue
    }
    duplicates.summaries += 1
    merged.set(key, {
      ...previous,
      request: keep(summary.request, previous.request),
      learned: keep(learned, previous.learned),
      completed: keep(summary.completed, previous.completed),
      nextSteps: keep(summary.nextSteps, previous.nextSteps),
      revision: previous.revision + 1,
      occurredAt: Math.max(previous.occurredAt, summary.occurredAt),
    })
  }
  const insertSummary = db.query(
    `INSERT INTO summaries (session_id, prompt_number, request, learned, completed, next_steps, revision, occurred_at, updated_at, rules_version, scanned_version)
     VALUES ($sessionId, $promptNumber, $request, $learned, $completed, $nextSteps, $revision, $occurredAt, $occurredAt, $rulesVersion, 0)
     ON CONFLICT (session_id, prompt_number) DO NOTHING`,
  )
  const summaryRead = read.summaries
  inBatches('summaries', merged.values(), (row) => {
    const added = insertSummary.run({ ...row, rulesVersion: RULES_VERSION }).changes > 0
    if (added) imported.summaries += 1
    else duplicates.summaries += 1
  })
  read.summaries = summaryRead

  const keys = [...new Set(mapping.projects.filter((entry) => !entry.skip).map((entry) => entry.into.key))]
  const byProject = db.query<{ key: string; observations: number }, { keys: string }>(
    `SELECT k.value AS key, (SELECT count(*) FROM observations o WHERE o.project_key = k.value) AS observations
     FROM json_each($keys) k ORDER BY observations DESC, key`,
  ).all({ keys: JSON.stringify(keys) })

  return {
    read,
    imported,
    duplicates,
    skipped: [...skipped].map(([key, count]) => {
      const [table, reason] = key.split('\0') as [string, string]
      return { table, reason, count }
    }),
    byProject,
  }
}

/** Sessions in projects this import made (held, with claude-mem names as aliases): what an earlier run already wrote. */
export function importedSessionIds(db: Database): number {
  return db.query<{ n: number }, []>(
    "SELECT count(*) AS n FROM sessions s JOIN projects p ON p.key = s.project_key WHERE p.merge_held = 1 AND p.aliases <> '[]'",
  ).get()?.n ?? 0
}

// The apply step of `kinfold import claude-mem`: adds the claude-mem history
// to a Kinfold store under the reviewed mapping.
//   - Every row written is recorded in imported_rows under its claude-mem id,
//     so a second run adds nothing, a run cut short continues, a row the
//     person has forgotten since stays forgotten, and undo.ts knows what to
//     remove.
//   - Kinfold's own memory wins. A session it has observed keeps only that
//     memory, and a project it knows keeps its name and merge settings.
//   - Text passes the same redaction as a captured event before it is stored.
// Writes go in transactions of `batch` rows, so a kill loses one batch at
// most. Vectors are left to the daemon's indexer.

import { mapType } from './types-map'
import type { ClaudeMem, CmCounts, CmObservation, CmPrompt, CmSession, CmSummary } from './read'
import type { Mapping, MappingEntry, MappingInto } from './plan'
import { cleanText } from '../capture/prepare'
import { DAY_MS } from '../data-control/retention'
import { observationHash } from '../observer/write'
import { PRIVATE_MARKER } from '../redaction/private-spans'
import type { RedactOptions } from '../redaction/redact'
import { RULES_VERSION } from '../redaction/rules'
import type { Database } from '../sqlite/types'
import { readDataSettings } from '../store/data-settings-store'
import { type ImportedKind, hasOwnMemory, importedRow, recordImported } from '../store/imported-store'
import { observationIdByHash } from '../store/observation-links'
import { insertObservation } from '../store/observer-store'
import { canonicalKey } from '../store/project-merge'
import { LOCAL_DEVICE, latestPromptNumber, upsertProject, upsertSession } from '../store/writes'

export const DEFAULT_BATCH = 1_000
export const IMPORT_SOURCE = 'claude-mem'

export const SKIP = {
  project: 'project skipped in the mapping',
  unlisted: 'its project is not in the mapping',
  session: 'session not imported',
  own: 'Kinfold has its own memory of this session',
  prompts: "Kinfold has this session's prompts",
  gone: 'removed from Kinfold after an earlier import',
  old: 'older than Kinfold keeps memories',
  empty: 'no title and no narrative',
  noPrompt: 'from before the first prompt Kinfold has of this session',
} as const

export type Counts = CmCounts
type Table = keyof Counts

export interface ApplyReport {
  read: Counts
  imported: Counts
  duplicates: Counts
  /** Earlier versions of a summary folded into the one that was written. */
  folded: number
  /** Rows with a text longer than Kinfold keeps, stored up to that length. */
  shortened: number
  /** Rows with a secret or a private span taken out before they were stored. */
  redacted: number
  skipped: Array<{ table: string; reason: string; count: number }>
  byProject: Array<{ key: string; name: string; observations: number }>
  /** True when `stop` ended the run before the last row. */
  stopped: boolean
}

/** claude-mem began writing while its file was read without locks; the rows so far are whole, and another run goes on from them. */
export class SourceChanged extends Error {
  constructor() {
    super('claude-mem started writing to its database while it was being read; run the same command again to go on')
  }
}

export interface ApplyOptions {
  now: number
  /** The marker key the capture path redacts with (loadMarkerKey). */
  redact: RedactOptions
  batch?: number
  /** Called after each committed batch with the rows done so far in that table. */
  progress?: (done: number, table: string) => void
  /** Asked after each batch: true ends the run there, and the next run goes on from it. */
  stop?: () => boolean
}

/** A session the person removed after an earlier import: its rows stay out too. */
const GONE = 'gone'

interface WrittenSession {
  id: number
  host: string
  /** Kinfold holds memory of its own here: nothing more is added. */
  own: boolean
  /** Kinfold captured this session itself, so its prompt numbers are Kinfold's and claude-mem's do not fit them. */
  captured: boolean
}

const zero = (): Counts => ({ sessions: 0, prompts: 0, observations: 0, summaries: 0 })
const blank = (text: string | null | undefined): boolean => text === null || text === undefined || text.trim() === ''

/** The first line that says something; what stands for a left-out private part does not. */
function firstLine(text: string): string {
  return text.split('\n').map((line) => line.trim()).find((line) => line !== '' && line !== PRIVATE_MARKER) ?? ''
}

/** Counts what happened to each row and commits them a batch at a time. */
class Tally {
  readonly read = zero()
  readonly imported = zero()
  readonly duplicates = zero()
  folded = 0
  redacted = 0
  shortened = 0
  stopped = false
  private readonly skips = new Map<string, number>()

  constructor(private readonly db: Database, private readonly size: number, private readonly options: Pick<ApplyOptions, 'progress' | 'stop'>, private readonly changed: () => boolean) {}

  skip(table: Table, reason: string, rows = 1): void {
    const key = `${table}\0${reason}`
    this.skips.set(key, (this.skips.get(key) ?? 0) + rows)
  }

  skipped(): ApplyReport['skipped'] {
    return [...this.skips].map(([key, count]) => {
      const [table, reason] = key.split('\0') as [string, string]
      return { table, reason, count }
    })
  }

  /** `rows` is a function so a run that was stopped does not read the tables it will not write. */
  async batches<T>(table: Table, rows: () => Iterable<T>, write: (row: T) => void): Promise<void> {
    if (this.stopped) return
    let chunk: T[] = []
    let done = 0
    const flush = async (): Promise<void> => {
      if (chunk.length === 0) return
      // Asked after the rows were read and before any is written.
      if (this.changed()) throw new SourceChanged()
      const rowsNow = chunk
      this.db.transaction(() => {
        for (const row of rowsNow) write(row)
      })()
      done += rowsNow.length
      chunk = []
      this.options.progress?.(done, table)
      // The writes above block the process; a Ctrl-C is only heard between them.
      await new Promise<void>((resolve) => setImmediate(resolve))
      this.stopped = this.options.stop?.() ?? false
    }
    for (const row of rows()) {
      chunk.push(row)
      if (chunk.length >= this.size) await flush()
      if (this.stopped) return
    }
    await flush()
  }
}

/** Redacts the text of one row, and says whether any of it changed for a secret or a private span. */
class Cleaner {
  private hits = 0
  private cuts = 0

  constructor(private readonly options: RedactOptions) {}

  text = (value: string | null, field: string): string => {
    if (blank(value)) return ''
    const cleaned = cleanText(value!, field, this.options)
    this.hits += cleaned.notes.filter((note) => note.rule !== 'oversize' && note.rule !== 'high_entropy_flagged').length
    this.cuts += cleaned.notes.filter((note) => note.rule === 'oversize').length
    return cleaned.value
  }

  /** What happened to the texts since the last call: one row's. */
  taken(): { redacted: boolean; shortened: boolean } {
    const found = { redacted: this.hits > 0, shortened: this.cuts > 0 }
    this.hits = 0
    this.cuts = 0
    return found
  }
}

/** The project Kinfold has for this key: itself, what it was merged into, or the one with the same first commit. Null: the import makes a new one. */
export function knownProject(db: Database, into: MappingInto): string | null {
  if (db.query('SELECT 1 FROM projects WHERE key = ?').get(into.key) !== null) return canonicalKey(db, into.key)
  if (into.rootCommit === null) return null
  return db.query<{ key: string }, [string]>(
    `SELECT p.key FROM projects p WHERE p.root_commit = ? AND p.merged_into IS NULL AND p.merge_held = 0
     ORDER BY (SELECT max(last_event_at) FROM sessions s WHERE s.project_key = p.key) DESC, p.key LIMIT 1`,
  ).get(into.rootCommit)?.key ?? null
}

/** The projects memory goes to. One is written only when something lands in it, so a project forgotten since is not made again empty. */
class Projects {
  private readonly keys = new Map<string, string>()

  constructor(private readonly db: Database, private readonly mapping: Mapping, private readonly now: number, private readonly clean: Cleaner) {}

  keyFor(into: MappingInto): string {
    const known = this.keys.get(into.key)
    if (known !== undefined) return known
    const key = knownProject(this.db, into) ?? this.create(into)
    this.keys.set(into.key, key)
    return key
  }

  /** New: the claude-mem names kept as aliases, and held out of the daemon's automatic merging. */
  private create(into: MappingInto): string {
    upsertProject(this.db, { key: into.key, kind: into.kind, displayName: this.clean.text(into.displayName, 'display_name') }, this.now)
    const names = this.mapping.projects.filter((entry) => !entry.skip && entry.into.key === into.key).map((entry) => this.clean.text(entry.name, 'aliases'))
    this.db.query('UPDATE projects SET aliases = $aliases, merge_held = 1, root_commit = $root WHERE key = $key')
      .run({ key: into.key, aliases: JSON.stringify([...new Set(names)].sort()), root: into.rootCommit })
    recordImported(this.db, IMPORT_SOURCE, 'project', into.key, null)
    return into.key
  }
}

class Import {
  private readonly tally: Tally
  private readonly clean: Cleaner
  private readonly projects: Projects
  private readonly entries: ReadonlyMap<string, MappingEntry>
  private readonly byMemory = new Map<string, WrittenSession | typeof GONE>()
  private readonly byContent = new Map<string, WrittenSession | typeof GONE>()
  private readonly cutoff: { observations: number; summaries: number; prompts: number }

  constructor(private readonly db: Database, private readonly mem: ClaudeMem, mapping: Mapping, options: ApplyOptions) {
    this.tally = new Tally(db, Math.max(1, options.batch ?? DEFAULT_BATCH), options, () => mem.changed())
    this.clean = new Cleaner(options.redact)
    this.projects = new Projects(db, mapping, options.now, this.clean)
    this.entries = new Map(mapping.projects.map((entry) => [entry.name, entry]))
    const { retention } = readDataSettings(db)
    const cutoff = (days: number | null): number => (days === null ? Number.NEGATIVE_INFINITY : options.now - days * DAY_MS)
    this.cutoff = { observations: cutoff(retention.observations), summaries: cutoff(retention.summaries), prompts: cutoff(retention.prompts) }
  }

  async run(): Promise<ApplyReport> {
    await this.tally.batches('sessions', () => this.mem.sessions(), (row) => this.session(row))
    await this.tally.batches('prompts', () => this.mem.prompts(), (row) => this.prompt(row))
    await this.tally.batches('observations', () => this.mem.observations(), (row) => this.observation(row))
    await this.tally.batches('summaries', () => this.mergedSummaries(), (row) => this.summary(row))
    const byProject = projectCounts(this.db)
    // Packs built before the import do not know these memories; each is rebuilt on its next use.
    this.db.query('DELETE FROM context_packs WHERE project_key IN (SELECT value FROM json_each($keys))').run({ keys: JSON.stringify(byProject.map((row) => row.key)) })
    const { read, imported, duplicates, folded, redacted, shortened, stopped } = this.tally
    return { read, imported, duplicates, folded, redacted, shortened, stopped, skipped: this.tally.skipped(), byProject }
  }

  /** Where a project's rows go; null, with the row counted, when they go nowhere. */
  private entryOf(table: Table, name: string): MappingEntry | null {
    const entry = this.entries.get(name)
    if (entry !== undefined && !entry.skip) return entry
    this.tally.skip(table, entry === undefined ? SKIP.unlisted : SKIP.project)
    return null
  }

  private session(row: CmSession): void {
    this.tally.read.sessions += 1
    const entry = this.entryOf('sessions', row.project)
    if (entry === null) return
    const sourceId = `${row.host}:${row.hostSessionId}`
    const record = importedRow(this.db, IMPORT_SOURCE, 'session', sourceId)
    if (record.state === 'gone') {
      this.remember(row, GONE)
      return this.tally.skip('sessions', SKIP.gone)
    }
    const known = this.db.query<{ id: number }, [string, string]>('SELECT id FROM sessions WHERE host = ? AND host_session_id = ?').get(row.host, row.hostSessionId)
    let id: number
    if (known === null) {
      id = upsertSession(this.db, {
        host: row.host, hostSessionId: row.hostSessionId, projectKey: this.projects.keyFor(entry.into), cwd: row.cwd, occurredAt: row.startedAt, device: LOCAL_DEVICE,
      })
      this.db.query('UPDATE sessions SET last_event_at = max(last_event_at, $lastAt), ended_at = coalesce(ended_at, $endedAt) WHERE id = $id')
        .run({ id, lastAt: row.lastAt, endedAt: row.endedAt })
      recordImported(this.db, IMPORT_SOURCE, 'session', sourceId, id)
      this.tally.imported.sessions += 1
    } else {
      id = known.id
      if (record.state === 'here') this.db.query('UPDATE sessions SET last_event_at = max(last_event_at, ?) WHERE id = ?').run(row.lastAt, id)
      this.tally.duplicates.sessions += 1
    }
    const captured = known !== null && record.state === 'new'
    this.remember(row, { id, host: row.host, own: known !== null && hasOwnMemory(this.db, id), captured })
  }

  private remember(row: CmSession, written: WrittenSession | typeof GONE): void {
    if (row.memorySessionId !== '') this.byMemory.set(row.memorySessionId, written)
    if (row.contentSessionId !== '') this.byContent.set(row.contentSessionId, written)
  }

  /** The session a row belongs to; null, with the row counted, when there is none to put it in. */
  private sessionOf(table: Table, sessions: ReadonlyMap<string, WrittenSession | typeof GONE>, id: string): WrittenSession | null {
    const session = sessions.get(id)
    if (session !== undefined && session !== GONE) return session
    this.tally.skip(table, session === GONE ? SKIP.gone : SKIP.session)
    return null
  }

  /** True when the row was dealt with here: written by an earlier run, forgotten since, or not to be written at all. */
  private settled(table: Table, kind: ImportedKind, sourceId: string, session: WrittenSession, tooOld: boolean, rows = 1): boolean {
    const record = importedRow(this.db, IMPORT_SOURCE, kind, sourceId)
    if (record.state === 'here') this.tally.duplicates[table] += rows
    else if (record.state === 'gone') this.tally.skip(table, SKIP.gone, rows)
    else if (session.own) this.tally.skip(table, SKIP.own, rows)
    else if (tooOld) this.tally.skip(table, SKIP.old, rows)
    else return false
    return true
  }

  private wrote(table: Table, kind: ImportedKind, sourceId: string, rowId: number): void {
    recordImported(this.db, IMPORT_SOURCE, kind, sourceId, rowId)
    this.tally.imported[table] += 1
    this.note()
  }

  private prompt(row: CmPrompt): void {
    this.tally.read.prompts += 1
    const session = this.sessionOf('prompts', this.byContent, row.contentSessionId)
    if (session === null) return
    const sourceId = `${row.contentSessionId}:${row.promptNumber}`
    if (this.settled('prompts', 'prompt', sourceId, session, row.occurredAt < this.cutoff.prompts)) return
    if (session.captured) return this.tally.skip('prompts', SKIP.prompts)
    const added = this.db.query<{ id: number }, Record<string, string | number>>(
      `INSERT INTO prompts (session_id, prompt_number, text, occurred_at, rules_version, scanned_version)
       VALUES ($sessionId, $promptNumber, $text, $occurredAt, $rulesVersion, 0)
       ON CONFLICT (session_id, prompt_number) DO NOTHING RETURNING id`,
    ).get({ sessionId: session.id, promptNumber: row.promptNumber, text: this.clean.text(row.text, 'text'), occurredAt: row.occurredAt, rulesVersion: RULES_VERSION })
    if (added === null) this.duplicate('prompts')
    else this.wrote('prompts', 'prompt', sourceId, added.id)
  }

  /** Counts what cleaning did to the row just written. */
  private note(): void {
    const { redacted, shortened } = this.clean.taken()
    if (redacted) this.tally.redacted += 1
    if (shortened) this.tally.shortened += 1
  }

  private duplicate(table: Table): void {
    this.clean.taken()
    this.tally.duplicates[table] += 1
  }

  private observation(row: CmObservation): void {
    this.tally.read.observations += 1
    const entry = this.entryOf('observations', row.project)
    if (entry === null) return
    const session = this.sessionOf('observations', this.byMemory, row.memorySessionId)
    if (session === null) return
    // The row number alone would clash between two claude-mem databases.
    const sourceId = `${row.memorySessionId}:${row.id}`
    if (this.settled('observations', 'observation', sourceId, session, row.occurredAt < this.cutoff.observations)) return
    const body = this.clean.text(row.narrative, 'narrative')
    // Taken from the cleaned text: a first line alone can hold half of a private part, which no rule would match.
    const title = blank(row.title) ? firstLine(body) : this.clean.text(row.title.trim(), 'title')
    if (title === '') {
      this.clean.taken()
      return this.tally.skip('observations', SKIP.empty)
    }
    const narrative = [body, this.clean.text(row.subtitle, 'subtitle')].filter((part) => !blank(part)).join('\n\n')
    const facts = row.facts.map((fact) => this.clean.text(fact, 'facts'))
    const files = row.files.map((file) => this.clean.text(file, 'files'))
    const type = mapType(row.type)
    const projectKey = this.projects.keyFor(entry.into)
    const contentHash = observationHash({ type, title, narrative, facts, files, evidence: { strength: 'interpretation', sourceEventIds: [] }, relations: [] })
    if (observationIdByHash(this.db, projectKey, contentHash) !== null) return this.duplicate('observations')
    insertObservation(this.db, {
      projectKey,
      sessionId: session.id,
      host: session.host,
      promptNumber: session.captured ? this.promptAt(session.id, row.occurredAt) : row.promptNumber,
      type,
      title,
      narrative,
      facts: JSON.stringify(facts),
      files: JSON.stringify(files),
      evidence: 'interpretation',
      sourceEventIds: '[]',
      observerModel: row.model === null ? IMPORT_SOURCE : `${IMPORT_SOURCE} (${this.clean.text(row.model, 'observer_model')})`,
      contentHash,
      occurredAt: row.occurredAt,
      createdAt: row.occurredAt,
    })
    this.wrote('observations', 'observation', sourceId, observationIdByHash(this.db, projectKey, contentHash)!)
  }

  /** In a session Kinfold captured: the prompt of its own that a moment falls under. */
  private promptAt(sessionId: number, at: number): number | null {
    return this.db.query<{ n: number }, [number, number]>(
      'SELECT prompt_number AS n FROM prompts WHERE session_id = ? AND occurred_at <= ? ORDER BY occurred_at DESC, prompt_number DESC LIMIT 1',
    ).get(sessionId, at)?.n ?? null
  }

  /** claude-mem keeps every revision of a turn's summary; Kinfold keeps one per prompt, so they are merged here as upsertSummary merges them in live capture. */
  private mergedSummaries(): MergedSummary[] {
    const merged = new Map<string, MergedSummary>()
    const lastPrompt = new Map<number, number>()
    for (const row of this.mem.summaries()) {
      this.tally.read.summaries += 1
      const session = this.sessionOf('summaries', this.byMemory, row.memorySessionId)
      if (session === null) continue
      if (!lastPrompt.has(session.id)) lastPrompt.set(session.id, latestPromptNumber(this.db, session.id))
      const promptNumber = session.captured ? this.promptAt(session.id, row.occurredAt) : row.promptNumber ?? lastPrompt.get(session.id)!
      if (promptNumber === null) {
        this.tally.skip('summaries', session.own ? SKIP.own : SKIP.noPrompt)
        continue
      }
      const sourceId = `${row.memorySessionId}:${row.id}`
      const key = `${session.id}:${promptNumber}`
      const previous = merged.get(key)
      merged.set(key, previous === undefined ? { session, sourceId, promptNumber, rows: 1, ...fieldsOf(row) } : mergeSummary(previous, fieldsOf(row)))
    }
    return [...merged.values()]
  }

  /** claude-mem has added versions of a summary since it was imported: the row takes them in and stays the import's. */
  private newer(row: MergedSummary): boolean {
    const record = importedRow(this.db, IMPORT_SOURCE, 'summary', row.sourceId)
    if (record.state !== 'here') return false
    const had = this.db.query<{ revision: number }, [number]>('SELECT revision FROM summaries WHERE id = ?').get(record.rowId)?.revision ?? row.rows
    if (row.rows <= had) return false
    this.db.query(
      `UPDATE summaries SET request = $request, learned = $learned, completed = $completed, next_steps = $nextSteps, revision = $revision,
         occurred_at = $occurredAt, updated_at = $occurredAt, rules_version = $rulesVersion, scanned_version = 0 WHERE id = $id`,
    ).run({ ...this.summaryText(row), id: record.rowId, revision: row.rows, occurredAt: row.occurredAt, rulesVersion: RULES_VERSION })
    // The new revision made the row Kinfold's own (schema v23's trigger); this one is the import's doing.
    recordImported(this.db, IMPORT_SOURCE, 'summary', row.sourceId, record.rowId)
    this.tally.folded += row.rows - had
    this.tally.duplicates.summaries += had
    this.note()
    return true
  }

  private summaryText(row: SummaryFields): { request: string; learned: string; completed: string; nextSteps: string } {
    return {
      request: this.clean.text(row.request, 'request'),
      learned: this.clean.text(row.learned, 'learned'),
      completed: this.clean.text(row.completed, 'completed'),
      nextSteps: this.clean.text(row.nextSteps, 'next_steps'),
    }
  }

  private summary(row: MergedSummary): void {
    if (this.newer(row)) return
    if (this.settled('summaries', 'summary', row.sourceId, row.session, row.occurredAt < this.cutoff.summaries, row.rows)) return
    this.tally.folded += row.rows - 1
    const added = this.db.query<{ id: number }, Record<string, string | number>>(
      `INSERT INTO summaries (session_id, prompt_number, request, learned, completed, next_steps, revision, occurred_at, updated_at, rules_version, scanned_version)
       VALUES ($sessionId, $promptNumber, $request, $learned, $completed, $nextSteps, $revision, $occurredAt, $occurredAt, $rulesVersion, 0)
       ON CONFLICT (session_id, prompt_number) DO NOTHING RETURNING id`,
    ).get({
      sessionId: row.session.id,
      promptNumber: row.promptNumber,
      ...this.summaryText(row),
      revision: row.rows,
      occurredAt: row.occurredAt,
      rulesVersion: RULES_VERSION,
    })
    if (added === null) this.duplicate('summaries')
    else this.wrote('summaries', 'summary', row.sourceId, added.id)
  }
}

interface SummaryFields {
  request: string
  learned: string
  completed: string
  nextSteps: string
  occurredAt: number
}

interface MergedSummary extends SummaryFields {
  session: WrittenSession
  /** The first of the claude-mem rows it was made of. */
  sourceId: string
  promptNumber: number
  /** How many claude-mem rows it was made of. */
  rows: number
}

function fieldsOf(row: CmSummary): SummaryFields {
  const labelled = (label: string, text: string | null): string => (blank(text) ? '' : `${label}: ${text!.trim()}`)
  return {
    request: row.request ?? '',
    learned: [row.learned ?? '', labelled('Investigated', row.investigated), labelled('Notes', row.notes)].filter((part) => !blank(part)).join('\n\n'),
    completed: row.completed ?? '',
    nextSteps: row.nextSteps ?? '',
    occurredAt: row.occurredAt,
  }
}

/** A later revision's field replaces the earlier one unless it is empty. */
function mergeSummary(previous: MergedSummary, next: SummaryFields): MergedSummary {
  const keep = (field: 'request' | 'learned' | 'completed' | 'nextSteps'): string => (blank(next[field]) ? previous[field] : next[field])
  return {
    ...previous,
    request: keep('request'),
    learned: keep('learned'),
    completed: keep('completed'),
    nextSteps: keep('nextSteps'),
    occurredAt: Math.max(previous.occurredAt, next.occurredAt),
    rows: previous.rows + 1,
  }
}

function projectCounts(db: Database): ApplyReport['byProject'] {
  return db.query<{ key: string; name: string; observations: number }, [string]>(
    `SELECT o.project_key AS key, p.display_name AS name, count(*) AS observations
     FROM imported_rows i JOIN observations o ON o.id = i.row_id JOIN projects p ON p.key = o.project_key
     WHERE i.source = ? AND i.kind = 'observation' GROUP BY 1 ORDER BY observations DESC, key`,
  ).all(IMPORT_SOURCE)
}

export function applyMapping(db: Database, mem: ClaudeMem, mapping: Mapping, options: ApplyOptions): Promise<ApplyReport> {
  return new Import(db, mem, mapping, options).run()
}

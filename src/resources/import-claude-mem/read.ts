// Reads a claude-mem database for `kinfold import claude-mem`: sessions,
// prompts, observations and summaries, never anything else and never a
// write. With a -wal or -shm beside the file the open is read-only on the
// plain path: claude-mem may be running and changing the file, and rows can
// be in the -wal alone. With neither, as `.backup` lays a copy out, it is
// immutable=1: a read-only open of a WAL-mode file cannot make its -shm. All
// reads share one transaction, so what claude-mem writes meanwhile is not
// seen at all rather than half seen.
// claude-mem has renamed and added columns over its versions, so each one is
// read under the name this file gives it, or as empty where it can be.
// claude-mem files memory under a folder name; merged_into_project, when
// set, is where claude-mem moved it, so that name wins. Memory whose
// session row is gone is kept under a stand-in session.

import { Database, constants } from 'bun:sqlite'
import { existsSync, statSync } from 'node:fs'
import { KNOWN_HOSTS } from '../../system/contract/event'

export const CLAUDE_MEM_TABLES = ['sdk_sessions', 'user_prompts', 'observations', 'session_summaries'] as const

export const STAND_IN_PREFIX = 'claude-mem:'

export interface CmSession {
  /** '' for a claude-mem session that never got a memory id (it holds prompts only). */
  memorySessionId: string
  /** '' for a stand-in. */
  contentSessionId: string
  host: string
  hostSessionId: string
  cwd: string
  project: string
  startedAt: number
  endedAt: number | null
  lastAt: number
  standIn: boolean
}

export interface CmObservation {
  id: number
  memorySessionId: string
  project: string
  type: string
  title: string
  subtitle: string
  narrative: string
  facts: string[]
  files: string[]
  promptNumber: number | null
  occurredAt: number
  model: string | null
}

export interface CmSummary {
  id: number
  memorySessionId: string
  promptNumber: number | null
  request: string | null
  investigated: string | null
  learned: string | null
  completed: string | null
  nextSteps: string | null
  notes: string | null
  occurredAt: number
}

export interface CmPrompt {
  contentSessionId: string
  promptNumber: number
  text: string
  occurredAt: number
}

export interface CmProjectStats {
  name: string
  observations: number
  sessions: number
  summaries: number
  prompts: number
  folders: string[]
}

export interface CmCounts {
  sessions: number
  observations: number
  summaries: number
  prompts: number
}

export interface ClaudeMem {
  readonly path: string
  sessions(): CmSession[]
  observations(): Iterable<CmObservation>
  summaries(): Iterable<CmSummary>
  prompts(): Iterable<CmPrompt>
  projects(): CmProjectStats[]
  /** Rows in the source tables; sessions counts the stand-ins too. */
  counts(): CmCounts
  /** True once claude-mem has begun writing to a file that was at rest when it was opened: what is read from then on may be torn. */
  changed(): boolean
  close(): void
}

interface SessionRow {
  contentSessionId: string
  memorySessionId: string | null
  project: string
  platform: string | null
  startedAt: number
  endedAt: number | null
  cwd: string | null
}

interface ObservationRow {
  id: number
  memorySessionId: string
  project: string
  type: string
  title: string | null
  subtitle: string | null
  narrative: string | null
  text: string | null
  facts: string | null
  filesRead: string | null
  filesModified: string | null
  promptNumber: number | null
  occurredAt: number
  model: string | null
}

const UPDATE_IT = 'update claude-mem and start it once, so it brings its database up to date, then import'

type CmTable = (typeof CLAUDE_MEM_TABLES)[number]

/** Per table, each column under its current name: the names older versions gave it, and whether the import can do without it. */
const COLUMNS: Readonly<Record<CmTable, Readonly<Record<string, { older?: string; optional?: true }>>>> = {
  sdk_sessions: {
    id: {}, content_session_id: { older: 'claude_session_id' }, memory_session_id: { older: 'sdk_session_id' }, project: {}, started_at_epoch: {},
    platform_source: { optional: true }, completed_at_epoch: { optional: true }, cwd: { optional: true },
  },
  user_prompts: { id: {}, content_session_id: { older: 'claude_session_id' }, prompt_number: {}, prompt_text: {}, created_at_epoch: {} },
  observations: {
    id: {}, memory_session_id: { older: 'sdk_session_id' }, project: {}, type: {}, created_at_epoch: {}, title: { optional: true }, subtitle: { optional: true },
    facts: { optional: true }, narrative: { optional: true }, text: { optional: true }, files_read: { optional: true }, files_modified: { optional: true },
    prompt_number: { optional: true }, generated_by_model: { optional: true }, merged_into_project: { optional: true },
  },
  session_summaries: {
    id: {}, memory_session_id: { older: 'sdk_session_id' }, project: {}, created_at_epoch: {}, request: { optional: true }, investigated: { optional: true },
    learned: { optional: true }, completed: { optional: true }, next_steps: { optional: true }, notes: { optional: true }, prompt_number: { optional: true },
    merged_into_project: { optional: true },
  },
}

/** A subquery that stands for the table, with every column above present under its current name. */
function sourceOf(db: Database, table: CmTable): string {
  const present = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((row) => row.name))
  if (present.size === 0) throw new Error(`claude-mem database has no ${table} table; ${UPDATE_IT}`)
  const columns = Object.entries(COLUMNS[table]).map(([name, { older, optional }]) => {
    if (present.has(name)) return name
    if (older !== undefined && present.has(older)) return `${older} AS ${name}`
    if (optional) return `NULL AS ${name}`
    throw new Error(`claude-mem database has no ${table}.${name} column; ${UPDATE_IT}`)
  })
  return `(SELECT ${columns.join(', ')} FROM ${table})`
}

const RENAMED_HOSTS: Readonly<Record<string, string>> = { claude: 'claude-code', gemini: 'gemini-cli', 'antigravity-cli': 'antigravity', kimi: 'kimi-code' }
const HOST_ID = /^[a-z][a-z0-9-]{0,40}$/

/** claude-mem's agent name as Kinfold's; its own default, Claude Code, for a name that is no id at all. */
function hostOf(platform: string | null): string {
  const name = platform ?? ''
  if ((KNOWN_HOSTS as readonly string[]).includes(name)) return name
  return RENAMED_HOSTS[name] ?? (HOST_ID.test(name) ? name : 'claude-code')
}

const PROJECT = 'coalesce(nullif(merged_into_project, \'\'), project)'

function stringList(text: string | null): string[] {
  if (text === null || text === '') return []
  try {
    const value: unknown = JSON.parse(text)
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

/** The most frequent name; a tie goes to `own`, then to the first name in sort order, so two runs agree. */
function majority(counts: ReadonlyMap<string, number> | undefined, own: string | null): string | null {
  if (counts === undefined || counts.size === 0) return own
  let best: string | null = null
  let bestCount = -1
  for (const [name, n] of [...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (n > bestCount || (n === bestCount && name === own)) {
      best = name
      bestCount = n
    }
  }
  return best
}

function addTo(map: Map<string, Map<string, number>>, id: string, name: string, n: number): void {
  const inner = map.get(id) ?? new Map<string, number>()
  inner.set(name, (inner.get(name) ?? 0) + n)
  map.set(id, inner)
}

/** What a file at rest looks like: a writer makes the -shm before it touches the file itself. */
function stateOf(path: string): string {
  const { size, mtimeMs } = statSync(path)
  return `${size}:${mtimeMs}:${existsSync(`${path}-shm`)}`
}

/** `atRest`: opened without locks, since nothing has the file open. */
function openReadOnly(path: string): { db: Database; atRest: boolean } {
  if (!existsSync(path)) throw new Error(`no claude-mem database at ${path}`)
  const wal = `${path}-wal`
  if (existsSync(`${path}-shm`) || (existsSync(wal) && statSync(wal).size > 0)) return { db: new Database(path, { readonly: true }), atRest: false }
  // URI parsing is off by default in some SQLite builds (Bun's own on Linux), so the flag is passed.
  return { db: new Database(`file:${encodeURI(path).replaceAll('?', '%3f').replaceAll('#', '%23')}?immutable=1`, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI), atRest: true }
}

export function openClaudeMem(path: string): ClaudeMem {
  const before = existsSync(path) ? stateOf(path) : ''
  const { db, atRest } = openReadOnly(path)
  const from = {} as Record<CmTable, string>
  try {
    try {
      db.exec('BEGIN')
      // The first read fixes the state every later one sees.
      db.query('SELECT count(*) FROM sqlite_master').get()
    } catch (error: unknown) {
      throw new Error(`${path} could not be read as a claude-mem database (${error instanceof Error ? error.message : 'unknown error'})`)
    }
    for (const table of CLAUDE_MEM_TABLES) from[table] = sourceOf(db, table)
  } catch (error: unknown) {
    db.close()
    throw error
  }

  let sessionCache: CmSession[] | null = null

  const sessions = (): CmSession[] => {
    if (sessionCache !== null) return sessionCache
    const observed = new Map<string, Map<string, number>>()
    for (const row of db.query<{ id: string; name: string; n: number }, []>(
      `SELECT memory_session_id AS id, ${PROJECT} AS name, count(*) AS n FROM ${from.observations} GROUP BY 1, 2`,
    ).all()) addTo(observed, row.id, row.name, row.n)
    const summarized = new Map<string, Map<string, number>>()
    for (const row of db.query<{ id: string; name: string; n: number }, []>(
      `SELECT memory_session_id AS id, ${PROJECT} AS name, count(*) AS n FROM ${from.session_summaries} GROUP BY 1, 2`,
    ).all()) addTo(summarized, row.id, row.name, row.n)
    const spans = new Map<string, { first: number; last: number }>()
    for (const row of db.query<{ id: string; first: number; last: number }, []>(
      `SELECT id, min(first) AS first, max(last) AS last FROM (
         SELECT memory_session_id AS id, min(created_at_epoch) AS first, max(created_at_epoch) AS last FROM ${from.observations} GROUP BY 1
         UNION ALL
         SELECT memory_session_id AS id, min(created_at_epoch) AS first, max(created_at_epoch) AS last FROM ${from.session_summaries} GROUP BY 1
       ) GROUP BY id`,
    ).all()) spans.set(row.id, { first: row.first, last: row.last })
    const promptLast = new Map(db.query<{ id: string; last: number }, []>(
      `SELECT content_session_id AS id, max(created_at_epoch) AS last FROM ${from.user_prompts} GROUP BY 1`,
    ).all().map((row) => [row.id, row.last]))

    const real = db.query<SessionRow, []>(
      `SELECT content_session_id AS contentSessionId, memory_session_id AS memorySessionId, project, platform_source AS platform,
         started_at_epoch AS startedAt, completed_at_epoch AS endedAt, cwd
       FROM ${from.sdk_sessions} ORDER BY started_at_epoch, id`,
    ).all()
    const known = new Set<string>()
    const out: CmSession[] = real.map((row) => {
      const memoryId = row.memorySessionId ?? ''
      if (memoryId !== '') known.add(memoryId)
      const span = memoryId === '' ? undefined : spans.get(memoryId)
      const lastAt = Math.max(row.startedAt, row.endedAt ?? 0, span?.last ?? 0, promptLast.get(row.contentSessionId) ?? 0)
      return {
        memorySessionId: memoryId,
        contentSessionId: row.contentSessionId,
        host: hostOf(row.platform),
        hostSessionId: row.contentSessionId,
        cwd: row.cwd ?? '',
        project: majority(memoryId === '' ? undefined : observed.get(memoryId), row.project) ?? row.project,
        startedAt: row.startedAt,
        endedAt: row.endedAt ?? null,
        lastAt,
        standIn: false,
      }
    })
    const orphans = [...spans.keys()].filter((id) => !known.has(id)).sort()
    for (const id of orphans) {
      const span = spans.get(id)!
      const rows = new Map<string, number>()
      for (const source of [observed.get(id), summarized.get(id)]) for (const [name, n] of source ?? []) rows.set(name, (rows.get(name) ?? 0) + n)
      out.push({
        memorySessionId: id,
        contentSessionId: '',
        host: 'claude-code',
        hostSessionId: `${STAND_IN_PREFIX}${id}`,
        cwd: '',
        project: majority(rows, null) ?? '',
        startedAt: span.first,
        endedAt: span.last,
        lastAt: span.last,
        standIn: true,
      })
    }
    sessionCache = out
    return out
  }

  function* observations(): Iterable<CmObservation> {
    const statement = db.query<ObservationRow, []>(
      `SELECT id, memory_session_id AS memorySessionId, ${PROJECT} AS project, type, title, subtitle, narrative, text, facts,
         files_read AS filesRead, files_modified AS filesModified, prompt_number AS promptNumber, created_at_epoch AS occurredAt,
         nullif(generated_by_model, '') AS model
       FROM ${from.observations} ORDER BY id`,
    )
    for (const row of statement.iterate()) {
      yield {
        id: row.id,
        memorySessionId: row.memorySessionId,
        project: row.project,
        type: row.type,
        title: row.title ?? '',
        subtitle: row.subtitle ?? '',
        // The first versions kept an observation as one text.
        narrative: row.narrative?.trim() ? row.narrative : row.text ?? row.narrative ?? '',
        facts: stringList(row.facts),
        files: [...new Set([...stringList(row.filesRead), ...stringList(row.filesModified)])].sort(),
        promptNumber: row.promptNumber,
        occurredAt: row.occurredAt,
        model: row.model,
      }
    }
  }

  function* summaries(): Iterable<CmSummary> {
    yield* db.query<CmSummary, []>(
      `SELECT id, memory_session_id AS memorySessionId, prompt_number AS promptNumber, request, investigated, learned, completed,
         next_steps AS nextSteps, notes, created_at_epoch AS occurredAt
       FROM ${from.session_summaries} ORDER BY id`,
    ).iterate()
  }

  function* prompts(): Iterable<CmPrompt> {
    yield* db.query<CmPrompt, []>(
      `SELECT content_session_id AS contentSessionId, prompt_number AS promptNumber, prompt_text AS text, created_at_epoch AS occurredAt
       FROM ${from.user_prompts} ORDER BY id`,
    ).iterate()
  }

  const projects = (): CmProjectStats[] => {
    const stats = new Map<string, CmProjectStats & { folderSet: Set<string> }>()
    const entry = (name: string) => {
      let found = stats.get(name)
      if (found === undefined) {
        found = { name, observations: 0, sessions: 0, summaries: 0, prompts: 0, folders: [], folderSet: new Set() }
        stats.set(name, found)
      }
      return found
    }
    const byMemory = new Map<string, string>()
    const byContent = new Map<string, string>()
    for (const session of sessions()) {
      const e = entry(session.project)
      e.sessions += 1
      if (session.cwd !== '') e.folderSet.add(session.cwd)
      if (session.memorySessionId !== '') byMemory.set(session.memorySessionId, session.project)
      if (session.contentSessionId !== '') byContent.set(session.contentSessionId, session.project)
    }
    for (const row of db.query<{ name: string; n: number }, []>(`SELECT ${PROJECT} AS name, count(*) AS n FROM ${from.observations} GROUP BY 1`).all()) {
      entry(row.name).observations += row.n
    }
    for (const row of db.query<{ id: string; n: number }, []>(`SELECT memory_session_id AS id, count(*) AS n FROM ${from.session_summaries} GROUP BY 1`).all()) {
      const name = byMemory.get(row.id)
      if (name !== undefined) entry(name).summaries += row.n
    }
    for (const row of db.query<{ id: string; n: number }, []>(`SELECT content_session_id AS id, count(*) AS n FROM ${from.user_prompts} GROUP BY 1`).all()) {
      const name = byContent.get(row.id)
      if (name !== undefined) entry(name).prompts += row.n
    }
    return [...stats.values()]
      .map(({ folderSet, ...rest }) => ({ ...rest, folders: [...folderSet].sort() }))
      .sort((a, b) => b.observations - a.observations || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  }

  const counts = (): CmCounts => {
    const n = (table: CmTable): number => db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${from[table]}`).get()?.n ?? 0
    return { sessions: sessions().length, observations: n('observations'), summaries: n('session_summaries'), prompts: n('user_prompts') }
  }

  return { path, sessions, observations, summaries, prompts, projects, counts, changed: () => atRest && (!existsSync(path) || stateOf(path) !== before), close: () => db.close(false) }
}

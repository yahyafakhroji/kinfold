// A small claude-mem database: the four tables the import reads, with only
// the columns it uses, and rows for each case the import has to handle.

import { Database } from 'bun:sqlite'

export const T = 1_780_000_000_000

const SCHEMA = `
CREATE TABLE sdk_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content_session_id TEXT NOT NULL,
  memory_session_id TEXT UNIQUE,
  project TEXT NOT NULL,
  platform_source TEXT NOT NULL DEFAULT 'claude',
  started_at_epoch INTEGER NOT NULL,
  completed_at_epoch INTEGER,
  cwd TEXT
);
CREATE TABLE user_prompts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content_session_id TEXT NOT NULL,
  prompt_number INTEGER NOT NULL,
  prompt_text TEXT NOT NULL,
  created_at_epoch INTEGER NOT NULL
);
CREATE TABLE observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_session_id TEXT NOT NULL,
  project TEXT NOT NULL,
  type TEXT NOT NULL,
  title TEXT,
  subtitle TEXT,
  facts TEXT,
  narrative TEXT,
  files_read TEXT,
  files_modified TEXT,
  prompt_number INTEGER,
  created_at_epoch INTEGER NOT NULL,
  generated_by_model TEXT,
  merged_into_project TEXT
);
CREATE TABLE session_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_session_id TEXT NOT NULL,
  project TEXT NOT NULL,
  request TEXT,
  investigated TEXT,
  learned TEXT,
  completed TEXT,
  next_steps TEXT,
  notes TEXT,
  prompt_number INTEGER,
  created_at_epoch INTEGER NOT NULL,
  merged_into_project TEXT
);
`

type Row = Record<string, string | number | null>

export const FIXTURE_SESSIONS: Row[] = [
  { content_session_id: 'c-app', memory_session_id: 'm-app', project: 'app', platform_source: 'claude', started_at_epoch: T, completed_at_epoch: T + 900, cwd: '/w/app' },
  { content_session_id: 'c-feat', memory_session_id: 'm-feat', project: 'app/feature-x', platform_source: 'claude', started_at_epoch: T + 1_000, completed_at_epoch: null, cwd: '/w/feature-x' },
  { content_session_id: 'c-nocwd', memory_session_id: 'm-nocwd', project: 'tool', platform_source: 'claude', started_at_epoch: T + 2_000, completed_at_epoch: T + 2_500, cwd: null },
  { content_session_id: 'c-oc', memory_session_id: 'm-oc', project: 'app', platform_source: 'opencode', started_at_epoch: T + 3_000, completed_at_epoch: null, cwd: '/w/app' },
  // A session claude-mem never gave a memory id: it holds prompts only.
  { content_session_id: 'c-nomem', memory_session_id: null, project: 'app', platform_source: 'claude', started_at_epoch: T + 4_000, completed_at_epoch: null, cwd: '/w/app' },
]

const obs = (row: Row): Row => ({ subtitle: null, facts: '[]', narrative: '', files_read: '[]', files_modified: '[]', prompt_number: 1, generated_by_model: 'claude-sonnet-4-6', merged_into_project: null, ...row })

export const FIXTURE_OBSERVATIONS: Row[] = [
  obs({ memory_session_id: 'm-app', project: 'app', type: 'discovery', title: 'App boots', narrative: 'It boots.', facts: '["boots fast"]', files_read: '["b.ts","a.ts"]', files_modified: '["a.ts"]', created_at_epoch: T + 100 }),
  obs({ memory_session_id: 'm-app', project: 'app', type: 'discovery</what_happened>', title: 'Broken type', narrative: 'The type leaked.', created_at_epoch: T + 200 }),
  obs({ memory_session_id: 'm-feat', project: 'app/feature-x', type: 'feature', title: 'Feature X added', subtitle: 'with a flag', narrative: 'Added X.', created_at_epoch: T + 1_100 }),
  obs({ memory_session_id: 'm-feat', project: 'app/feature-x', type: 'bug', title: 'Feature X tested', narrative: 'Found a bug.', created_at_epoch: T + 1_200, prompt_number: 2 }),
  // Moved by claude-mem from a project that has no rows of its own left.
  obs({ memory_session_id: 'm-feat', project: 'app-legacy', merged_into_project: 'app', type: 'decision', title: 'Legacy note', narrative: 'Kept.', created_at_epoch: T + 1_300 }),
  // Moved into a name that has no rows of its own.
  obs({ memory_session_id: 'm-app', project: 'app', merged_into_project: 'old-name', type: 'change', title: 'Renamed note', narrative: 'Renamed.', created_at_epoch: T + 300, generated_by_model: null }),
  obs({ memory_session_id: 'm-nocwd', project: 'tool', type: 'bug', title: 'Tool bug', narrative: 'Crashes.', facts: 'not json', created_at_epoch: T + 2_100 }),
  obs({ memory_session_id: 'm-oc', project: 'app', type: 'change', title: '', narrative: 'First line\nsecond line', created_at_epoch: T + 3_100 }),
  obs({ memory_session_id: 'm-orphan', project: 'tool', type: 'decision', title: 'Orphan decision', narrative: 'Chose A.', created_at_epoch: T + 5_000 }),
  obs({ memory_session_id: 'm-orphan', project: 'tool', type: 'discovery', title: 'Orphan two', narrative: 'Saw B.', created_at_epoch: T + 6_000 }),
  obs({ memory_session_id: 'm-nocwd', project: 'tool', type: 'discovery', title: '', narrative: '  ', created_at_epoch: T + 2_200 }),
]

const sum = (row: Row): Row => ({ request: null, investigated: null, learned: null, completed: null, next_steps: null, notes: null, prompt_number: 1, merged_into_project: null, ...row })

export const FIXTURE_SUMMARIES: Row[] = [
  sum({ memory_session_id: 'm-app', project: 'app', request: 'Boot the app', investigated: 'The boot path', learned: 'It boots', completed: 'Booted', next_steps: 'Ship', notes: 'Fast box', created_at_epoch: T + 400 }),
  sum({ memory_session_id: 'm-app', project: 'app', completed: 'Booted twice', created_at_epoch: T + 500 }),
  sum({ memory_session_id: 'm-feat', project: 'app/feature-x', request: 'Add X', prompt_number: null, created_at_epoch: T + 1_400 }),
  sum({ memory_session_id: 'm-orphan', project: 'tool', request: 'Orphan request', created_at_epoch: T + 7_000 }),
]

export const FIXTURE_PROMPTS: Row[] = [
  { content_session_id: 'c-app', prompt_number: 1, prompt_text: 'boot the app', created_at_epoch: T + 10 },
  { content_session_id: 'c-app', prompt_number: 2, prompt_text: 'again', created_at_epoch: T + 600 },
  { content_session_id: 'c-feat', prompt_number: 1, prompt_text: 'add x', created_at_epoch: T + 1_010 },
  { content_session_id: 'c-feat', prompt_number: 2, prompt_text: 'test x', created_at_epoch: T + 1_150 },
  { content_session_id: 'c-oc', prompt_number: 1, prompt_text: 'change it', created_at_epoch: T + 3_010 },
  { content_session_id: 'c-nomem', prompt_number: 1, prompt_text: 'hello', created_at_epoch: T + 4_010 },
]

function insert(db: Database, table: string, rows: readonly Row[]): void {
  for (const row of rows) {
    const columns = Object.keys(row)
    db.query(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((c) => `$${c}`).join(', ')})`)
      .run(Object.fromEntries(columns.map((c) => [`$${c}`, row[c] ?? null])))
  }
}

export function fixtureObservation(row: Row): Row {
  return obs(row)
}

/** In one transaction: a commit per row takes over 20 s for a few thousand rows on a Windows runner. */
export function insertRows(db: Database, table: string, rows: readonly Row[]): void {
  db.transaction(() => insert(db, table, rows))()
}

/** Writes the fixture to `path` in WAL mode, as claude-mem keeps its file; `omit` leaves one table out. */
export function buildClaudeMemFixture(path: string, options: { omit?: string } = {}): void {
  const db = new Database(path, { create: true })
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(SCHEMA)
  if (options.omit !== undefined) db.exec(`DROP TABLE ${options.omit}`)
  const tables: Array<[string, Row[]]> = [['sdk_sessions', FIXTURE_SESSIONS], ['user_prompts', FIXTURE_PROMPTS], ['observations', FIXTURE_OBSERVATIONS], ['session_summaries', FIXTURE_SUMMARIES]]
  for (const [table, rows] of tables) if (table !== options.omit) insert(db, table, rows)
  db.close(false)
}

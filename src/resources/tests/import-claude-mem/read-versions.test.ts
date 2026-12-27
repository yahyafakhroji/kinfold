// The reader against other claude-mem versions: older column sets and names,
// other agents, and a database claude-mem is writing to at the time.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ClaudeMem, openClaudeMem } from '../../import-claude-mem/read'
import { FIXTURE_SESSIONS, FIXTURE_SUMMARIES, T, buildClaudeMemFixture, fixtureObservation, insertRows } from './fixture.test-support'

let root: string
let path: string
let open: ClaudeMem[]
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kinfold-cm-versions-'))
  path = join(root, 'claude-mem.db')
  open = []
  buildClaudeMemFixture(path)
})
afterEach(() => {
  for (const mem of open) mem.close()
  rmSync(root, { recursive: true, force: true })
})

function edit(statements: readonly string[]): void {
  const writer = new Database(path)
  for (const sql of statements) writer.exec(sql)
  writer.close(false)
}

function read(): ClaudeMem {
  const mem = openClaudeMem(path)
  open.push(mem)
  return mem
}

const without = (table: string, column: string): string => `ALTER TABLE ${table} DROP COLUMN ${column}`
const renamed = (table: string, from: string, to: string): string => `ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`

test('a database from before merged projects, model names, agent names and folders reads with those left empty', () => {
  edit([
    without('observations', 'merged_into_project'), without('observations', 'generated_by_model'), without('session_summaries', 'merged_into_project'),
    without('sdk_sessions', 'platform_source'), without('sdk_sessions', 'cwd'),
  ])
  const mem = read()
  expect(mem.sessions().find((row) => row.hostSessionId === 'c-app')).toMatchObject({ host: 'claude-code', cwd: '', project: 'app' })
  expect([...mem.observations()].find((row) => row.title === 'Legacy note')).toMatchObject({ project: 'app-legacy', model: null })
  expect([...mem.summaries()]).toHaveLength(FIXTURE_SUMMARIES.length)
  expect(mem.projects().map((row) => row.name)).toContain('app-legacy')
})

test('the session id columns are read under the names older versions gave them', () => {
  edit([
    renamed('sdk_sessions', 'content_session_id', 'claude_session_id'), renamed('sdk_sessions', 'memory_session_id', 'sdk_session_id'),
    renamed('user_prompts', 'content_session_id', 'claude_session_id'),
    renamed('observations', 'memory_session_id', 'sdk_session_id'), renamed('session_summaries', 'memory_session_id', 'sdk_session_id'),
  ])
  const mem = read()
  expect(mem.sessions()).toHaveLength(FIXTURE_SESSIONS.length + 1)
  expect([...mem.prompts()][0]).toMatchObject({ contentSessionId: 'c-app', text: 'boot the app' })
  expect([...mem.observations()][0]).toMatchObject({ memorySessionId: 'm-app', title: 'App boots' })
  expect(mem.projects()[0]).toMatchObject({ name: 'app', observations: 4, summaries: 2, prompts: 4 })
})

test('a column the import cannot do without is refused by name, with what to do', () => {
  edit([renamed('observations', 'created_at_epoch', 'made_at')])
  expect(() => read()).toThrow('claude-mem database has no observations.created_at_epoch column; update claude-mem and start it once, so it brings its database up to date, then import')
})

test('a file that is not a database is refused as one', () => {
  const other = join(root, 'notes.db')
  writeFileSync(other, 'not a database, only some text '.repeat(40))
  expect(() => openClaudeMem(other)).toThrow(`${other} could not be read as a claude-mem database`)
})

test('the oldest observations keep their one text column', () => {
  edit(['ALTER TABLE observations ADD COLUMN text TEXT', "UPDATE observations SET text = 'Old style note' WHERE title = '' AND narrative = '  '"])
  expect([...read().observations()].map((row) => row.narrative)).toContain('Old style note')
})

test("claude-mem's agent names become Kinfold's", () => {
  const names: Record<string, string> = {
    claude: 'claude-code', codex: 'codex', cursor: 'cursor', 'gemini-cli': 'gemini-cli', gemini: 'gemini-cli', 'antigravity-cli': 'antigravity',
    kimi: 'kimi-code', pi: 'pi', 'Odd Name!': 'claude-code', '': 'claude-code',
  }
  const writer = new Database(path)
  for (const name of Object.keys(names)) insertRows(writer, 'sdk_sessions', [{ content_session_id: `h-${name}`, memory_session_id: null, project: 'app', platform_source: name, started_at_epoch: T }])
  writer.close(false)
  const hosts = Object.fromEntries(read().sessions().filter((row) => row.hostSessionId.startsWith('h-')).map((row) => [row.hostSessionId.slice(2), row.host]))
  expect(hosts).toEqual(names)
})

test('rows claude-mem writes while the import reads are not half seen', () => {
  const writer = new Database(path)
  writer.exec('PRAGMA journal_mode = WAL')
  // An empty -wal beside a live writer: the file must still be opened as one that can change.
  writer.query('PRAGMA wal_checkpoint(TRUNCATE)').all()
  try {
    const late = (title: string): void => insertRows(writer, 'observations', [fixtureObservation({ memory_session_id: 'm-late', project: 'late', type: 'discovery', title, created_at_epoch: T + 9_000 })])
    const titles = (mem: ClaudeMem): string[] => [...mem.observations()].map((row) => row.title)
    const empty = read()
    late('First')
    // By now the -wal holds a row, the other way a live database is found.
    const filled = read()
    late('Second')
    expect([titles(empty).includes('First'), titles(filled).includes('First'), titles(filled).includes('Second')]).toEqual([false, true, false])
    expect(filled.counts().observations - empty.counts().observations).toBe(1)
    expect(titles(read())).toContain('Second')
  } finally {
    writer.close(false)
  }
})

test('a claude-mem that starts while a file at rest is read is noticed', () => {
  // macOS keeps the side files after the last close; a copy or another system has none.
  for (const suffix of ['-wal', '-shm']) rmSync(`${path}${suffix}`, { force: true })
  const mem = read()
  expect(mem.changed()).toBe(false)
  const writer = new Database(path)
  try {
    insertRows(writer, 'user_prompts', [{ content_session_id: 'c-app', prompt_number: 9, prompt_text: 'late', created_at_epoch: T + 900 }])
    expect(mem.changed()).toBe(true)
    // Opened while it runs, the file is read under SQLite's own locks, so more writes do not matter.
    expect(read().changed()).toBe(false)
  } finally {
    writer.close(false)
  }
})

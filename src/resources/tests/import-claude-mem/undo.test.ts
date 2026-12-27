import { afterEach, beforeEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { type TempStore, openTempStore, seedEvent } from '../observer/test-support'
import { purge } from '../../data-control/purge'
import { applyMapping } from '../../import-claude-mem/apply'
import { type Mapping, planMapping } from '../../import-claude-mem/plan'
import { type ClaudeMem, openClaudeMem } from '../../import-claude-mem/read'
import { countImported, undoImport } from '../../import-claude-mem/undo'
import { insertObservation } from '../../store/observer-store'
import { writeSharedSummary } from '../../store/summary-share'
import { insertPrompt, setPromptReply, upsertProject, upsertSession } from '../../store/writes'
import { T, buildClaudeMemFixture } from './fixture.test-support'

const NOW = T + 100_000
let temp: TempStore
let mem: ClaudeMem
beforeEach(() => {
  temp = openTempStore('kinfold-cm-undo-')
  buildClaudeMemFixture(join(temp.root, 'claude-mem.db'))
  mem = openClaudeMem(join(temp.root, 'claude-mem.db'))
})
afterEach(() => {
  mem.close()
  temp.cleanup()
})

const db = () => temp.store.db
const plan = (): Mapping => planMapping(mem, { git: () => null, exists: () => false, listDir: () => [], now: NOW, source: 'fixture' })
const apply = () => applyMapping(db(), mem, plan(), { now: NOW, redact: { hmacKey: 'a'.repeat(64) } })
const undo = () => undoImport(db(), () => NOW)

const TABLES = ['projects', 'sessions', 'prompts', 'observations', 'summaries', 'events', 'imported_rows'] as const
const dump = (): string => JSON.stringify(TABLES.map((table) => db().query(`SELECT * FROM ${table} ORDER BY 1, 2`).all()))
const matches = (word: string): number => db().query<{ n: number }, [string]>('SELECT count(*) AS n FROM observations_fts WHERE observations_fts MATCH ?').get(word)!.n

function live(hostSessionId: string, title: string): number {
  upsertProject(db(), { key: 'app', kind: 'path', displayName: 'Live app' }, T)
  const sessionId = upsertSession(db(), { host: 'claude-code', hostSessionId, projectKey: 'app', cwd: '/w/app', occurredAt: T + 20_000, device: 'local' })
  insertObservation(db(), {
    projectKey: 'app', sessionId, host: 'claude-code', promptNumber: null, type: 'discovery', title, narrative: '', facts: '[]', files: '[]',
    evidence: 'tool-verified', sourceEventIds: '[]', observerModel: 'haiku', contentHash: `hash-${title}`, occurredAt: T + 20_000, createdAt: T + 20_000,
  })
  return sessionId
}

test('undo leaves the store as it was before the import', async () => {
  live('live-1', 'Kept')
  const before = dump()
  await apply()
  expect(dump()).not.toBe(before)
  expect(countImported(db())).toEqual({ sessions: 6, prompts: 6, observations: 10, summaries: 3 })
  undo()
  expect(dump()).toBe(before)
  expect(matches('boots')).toBe(0)
  expect(countImported(db())).toEqual({ sessions: 0, prompts: 0, observations: 0, summaries: 0 })
})

test('undo keeps what Kinfold recorded in an imported session and project since', async () => {
  await apply()
  const sessionId = live('c-app', 'Resumed later')
  insertPrompt(db(), { sessionId, promptNumber: 3, text: 'resumed', occurredAt: T + 20_000 })
  seedEvent(temp.store, sessionId, { kind: 'tool_result', at: T + 20_001, tool: { name: 'Bash', output: 'ok' } })
  undo()
  expect(db().query('SELECT title FROM observations').all()).toEqual([{ title: 'Resumed later' }])
  expect(db().query('SELECT host_session_id AS id FROM sessions').all()).toEqual([{ id: 'c-app' }])
  expect(db().query('SELECT text FROM prompts').all()).toEqual([{ text: 'resumed' }])
  expect(db().query('SELECT key FROM projects').all()).toEqual([{ key: 'app' }])
  expect(db().query<{ n: number }, []>('SELECT count(*) AS n FROM events').get()!.n).toBe(1)
})

test('undo keeps a summary or a reply Kinfold wrote on an imported prompt, with that prompt', async () => {
  await apply()
  const id = (host: string): number => db().query<{ id: number }, [string]>('SELECT id FROM sessions WHERE host_session_id = ?').get(host)!.id
  const text = (completed: string) => ({ request: 'r', learned: '', completed, nextSteps: '' })
  // c-app prompt 1 has an imported summary, which Kinfold's overwrites; c-oc prompt 1 has none; c-app prompt 2 gets a reply only.
  writeSharedSummary(db(), { sessionId: id('c-app'), projectKey: 'app', promptNumber: 1, summary: text('over an imported one'), occurredAt: T + 20_000, now: T + 20_000 })
  writeSharedSummary(db(), { sessionId: id('c-oc'), projectKey: 'app', promptNumber: 1, summary: text('a new one'), occurredAt: T + 20_000, now: T + 20_000 })
  setPromptReply(db(), id('c-app'), 2, 'the reply')
  undo()
  expect(db().query('SELECT completed FROM summaries ORDER BY completed').all()).toEqual([{ completed: 'a new one' }, { completed: 'over an imported one' }])
  expect(db().query('SELECT text, reply_text AS reply FROM prompts ORDER BY text').all()).toEqual([
    { text: 'again', reply: 'the reply' }, { text: 'boot the app', reply: null }, { text: 'change it', reply: null },
  ])
  expect(db().query('SELECT host_session_id AS id FROM sessions ORDER BY id').all()).toEqual([{ id: 'c-app' }, { id: 'c-oc' }])
})

test('a memory that took the id of a forgotten imported one is not undone', async () => {
  await apply()
  const last = db().query<{ id: number }, []>('SELECT max(id) AS id FROM observations').get()!.id
  purge(db(), { kind: 'observation', id: last }, { dryRun: false, now: () => NOW })
  live('live-1', 'Took the id')
  expect(db().query<{ id: number }, []>("SELECT id FROM observations WHERE title = 'Took the id'").get()!.id).toBe(last)
  undo()
  expect(db().query('SELECT title FROM observations').all()).toEqual([{ title: 'Took the id' }])
})

test('after an undo the import can run again, and brings back what was forgotten too', async () => {
  await apply()
  purge(db(), { kind: 'project', key: 'tool' }, { dryRun: false, now: () => NOW })
  undo()
  expect(countImported(db()).sessions).toBe(0)
  expect((await apply()).imported).toEqual({ sessions: 6, prompts: 6, observations: 10, summaries: 3 })
})

test('undo with nothing imported changes nothing', async () => {
  live('live-1', 'Kept')
  const before = dump()
  undo()
  expect(dump()).toBe(before)
})

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type MemoryReader, openMemoryReader } from '../../../resources/store/reader'
import { type McpFixture, NOW, PROJECT_A, T0, openMcpFixture, seedMcpObservation } from './test-support'
import { type ToolResult, callTool } from '../../mcp/tools'

// What the code check found, as the search tools say it: a short note on an index line, and every file and name in get_observations.

let fixture: McpFixture
let reader: MemoryReader | null
beforeEach(() => {
  fixture = openMcpFixture()
  reader = openMemoryReader(fixture.dataDir)
})
afterEach(() => {
  reader?.close()
  fixture.cleanup()
})

async function call(name: string, args: unknown): Promise<ToolResult> {
  const outcome = await callTool(name, args, { reader: () => reader, projectKey: PROJECT_A, now: () => NOW })
  if (outcome === null) throw new Error(`no tool ${name}`)
  return outcome.result
}
const seedMarked = (title: string, filesGone: number, names: string[], files: { path: string; to: string | null }[]): number => {
  const id = seedMcpObservation(fixture.store, { sessionId: fixture.sessionA, projectKey: PROJECT_A, title, at: T0 + 10 })
  fixture.store.db.query('INSERT INTO observation_code_state (observation_id, files_gone, names_gone, files) VALUES (?, ?, ?, ?)').run(id, filesGone, JSON.stringify(names), JSON.stringify(files))
  return id
}

test('a search line carries the note, and the JSON the same facts', async () => {
  seedMarked('Gizmo rows are capped', 1, [], [{ path: 'src/a.ts', to: null }])
  const found = await call('search', { query: 'gizmo' })
  expect(found.content[0]!.text).toContain('Gizmo rows are capped (its files were deleted)')
  expect(found.structuredContent.results).toEqual([expect.objectContaining({ filesGone: true, namesGone: [] })])
})

test('get_observations lists each moved or deleted file and every name that left the code', async () => {
  const id = seedMarked('Gizmo rows are capped', 0, ['aOne', 'bTwo', 'cThree'], [{ path: 'src/a.ts', to: null }, { path: 'src/b.ts', to: 'src/c.ts' }])
  const full = await call('get_observations', { ids: [id] })
  const text = full.content[0]!.text
  expect(text).toContain('(no longer in the code: aOne, bTwo and 1 more)')
  expect(text).toContain('since then: src/a.ts was deleted, src/b.ts is now src/c.ts')
  expect(text).toContain('no longer in the code: aOne, bTwo, cThree')
  expect(full.structuredContent.observations).toEqual([expect.objectContaining({ namesGone: ['aOne', 'bTwo', 'cThree'], movedFiles: [{ path: 'src/a.ts', to: null }, { path: 'src/b.ts', to: 'src/c.ts' }] })])
})

test('a memory with nothing to say has no extra line', async () => {
  const id = seedMcpObservation(fixture.store, { sessionId: fixture.sessionA, projectKey: PROJECT_A, title: 'Gizmo rows are capped', at: T0 + 10 })
  expect((await call('get_observations', { ids: [id] })).content[0]!.text).not.toMatch(/since then|no longer/)
})

test('a store from before v24 is read without the note', async () => {
  reader?.close()
  fixture.store.db.run('DROP TRIGGER observation_code_state_rewritten')
  fixture.store.db.run('DROP TABLE observation_code_state')
  reader = openMemoryReader(fixture.dataDir)
  const id = seedMcpObservation(fixture.store, { sessionId: fixture.sessionA, projectKey: PROJECT_A, title: 'Gizmo rows are capped', at: T0 + 10 })
  expect((await call('get_observations', { ids: [id] })).content[0]!.text).toContain('Gizmo rows are capped')
})

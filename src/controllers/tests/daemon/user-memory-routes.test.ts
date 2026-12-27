import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT, type TempStore, openTempStore, seedSession } from '../../../resources/tests/observer/test-support'
import { type RunningDaemon, startDaemon } from '../../daemon/daemon'
import { isHubOnly } from '../../central/device-routes'

let temp: TempStore
let daemon: RunningDaemon
let logs: string[]

beforeEach(() => {
  temp = openTempStore('sam-user-memory-routes-')
  seedSession(temp.store, 'claude-code', 'cc-1')
  logs = []
  daemon = startDaemon({ dataDir: temp.dataDir, port: 0, fallbackDrainMs: 60_000, log: (line) => logs.push(line) })
})
afterEach(async () => {
  await daemon.stop()
  temp.cleanup()
})

const token = (): string => readFileSync(join(temp.dataDir, 'daemon.token'), 'utf8').trim()
async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, { method, headers: { authorization: `Bearer ${token()}` }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, body: await response.json() }
}

test('remember, correct and undo over HTTP, with no text or project in the log', async () => {
  const added = await call('POST', '/data/memories', { text: 'Deploys run from main', project: PROJECT })
  expect(added).toMatchObject({ status: 200, body: { already: false, hidden: 0, projectKey: PROJECT, projectName: 'repo' } })
  const { id } = added.body
  const corrected = await call('POST', `/data/memories/${id}/correct`, { text: 'Deploys run from release' })
  expect(corrected).toMatchObject({ status: 200, body: { replaced: id } })
  expect((await call('GET', `/memory/observations/${id}`)).body.contradictedBy).toBe(corrected.body.id)
  expect(await call('POST', `/data/memories/${id}/undo`, {})).toEqual({ status: 200, body: { removed: corrected.body.id, restored: id } })
  expect((await call('GET', `/memory/observations/${id}`)).body.contradictedBy).toBeNull()
  const log = logs.join('\n')
  expect(log).toContain('memory remembered')
  expect(log).not.toContain('Deploys')
  expect(log).not.toContain(PROJECT)
})

test('a folder names its project, also one Kinfold has not seen', async () => {
  const folder = join(temp.root, 'fresh')
  mkdirSync(folder)
  const added = await call('POST', '/data/memories', { text: 'A new place', cwd: folder })
  expect(added).toMatchObject({ status: 200, body: { projectName: 'fresh' } })
  const row = await call('GET', `/memory/observations/${added.body.id}`)
  expect(row.body.projectKey).toBe(added.body.projectKey)
})

test('a bad body, an unknown project and an unknown memory are refused, and nothing is stored', async () => {
  const bad = [{}, { text: 'x' }, { text: 'x', cwd: 'relative' }, { text: 'x', cwd: '/a', project: 'b' }, { text: '', project: PROJECT }, { text: 'x', project: PROJECT, extra: 1 }]
  for (const body of bad) expect((await call('POST', '/data/memories', body)).status).toBe(400)
  expect((await call('POST', '/data/memories', { text: 'x', project: 'no/such' })).status).toBe(404)
  expect((await call('POST', '/data/memories/999/correct', { text: 'x' })).status).toBe(404)
  expect((await call('POST', '/data/memories/999/correct', { text: '' })).status).toBe(400)
  expect((await call('POST', '/data/memories/999/undo', {})).status).toBe(404)
  expect((await call('GET', '/data/memories')).status).toBe(405)
  expect(temp.store.db.query('SELECT count(*) AS n FROM observations').get()).toEqual({ n: 0 })
})

test('pin and unpin over HTTP: the answer counts the pins, the log has no text', async () => {
  const { id } = (await call('POST', '/data/memories', { text: 'Never edit generated files', project: PROJECT })).body
  expect(await call('POST', `/data/memories/${id}/pin`)).toEqual({ status: 200, body: { id, changed: true, pinned: 1, limit: 10, projectKey: PROJECT, projectName: 'repo' } })
  expect((await call('GET', `/memory/observations/${id}`)).body.pinned).toBe(true)
  expect(await call('POST', `/data/memories/${id}/unpin`, {})).toMatchObject({ status: 200, body: { id, changed: true, pinned: 0, replacedBy: null } })
  expect((await call('POST', '/data/memories/999/pin')).status).toBe(404)
  expect((await call('GET', `/data/memories/${id}/pin`)).status).toBe(405)
  expect(logs.join('\n')).toContain(`memory pinned id=${id}`)
  expect(logs.join('\n')).not.toContain('generated files')
})

test('a central device sends these to the hub', () => {
  for (const path of ['/data/memories', '/data/memories/1/correct', '/data/memories/1/undo', '/data/memories/1/pin', '/data/memories/1/unpin']) expect(isHubOnly('POST', path)).toBe(true)
})

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { USAGE } from '../../install/args'
import { type ImportArgs, parseImportArgs, runImportCommand } from '../../cli/import-cli'
import { readArchive } from '../../../resources/backup/archive'
import { parseMapping } from '../../../resources/import-claude-mem/plan'
import { openClaudeMem } from '../../../resources/import-claude-mem/read'
import type { InstallEnv } from '../../../resources/install-plan/env'
import { DB_KEY_REF } from '../../../resources/secrets/credentials'
import { dbKeyStoreOf } from '../../../resources/sqlite/keys'
import { maintenancePath } from '../../../resources/sqlite/open'
import { DB_FILE } from '../../../resources/store/data-dir'
import { openStore } from '../../../resources/store/db'
import { upsertProject, upsertSession } from '../../../resources/store/writes'
import { templateStore } from '../../../resources/tests/backup/store-templates.test-support'
import { buildClaudeMemFixture, insertRows } from '../../../resources/tests/import-claude-mem/fixture.test-support'
import { PAUSED_FILE } from '../../install/service/pause'
import { UPDATE_LOCK_FILE } from '../../update/lock'
import { type FakeService, type FakeWorld, type RecordingKeyStore, createWorld, fakeService, recordingKeyStore } from '../install/test-support'

let world: FakeWorld
let service: FakeService
let keyStore: RecordingKeyStore
let cmDir: string
let dbPath: string
let asked: string[]
beforeEach(() => {
  world = createWorld()
  service = fakeService({ running: true })
  keyStore = recordingKeyStore()
  const { key } = templateStore('encrypted', world.dataDir)
  keyStore.set(DB_KEY_REF, key!)
  cmDir = join(world.home, '.claude-mem')
  mkdirSync(cmDir)
  dbPath = join(cmDir, 'claude-mem.db')
  buildClaudeMemFixture(dbPath)
  asked = []
})
afterEach(() => world.cleanup())

/** The daemon answers /health exactly while its service runs. */
const env = (overrides: Partial<InstallEnv> = {}, answer = ''): InstallEnv => ({
  ...world.env,
  keyStore,
  service,
  fetch: async () => {
    if (!(await service.isRunning())) throw new TypeError('connection refused')
    return Response.json({ ok: true, version: '0', schemaVersion: 1 })
  },
  io: { interactive: true, ask: async (question) => (asked.push(question), answer), askSecret: async () => '', readStdin: async () => '' },
  ...overrides,
})

const RUN: ImportArgs = { command: 'run', db: null, yes: true }
const text = (): string => world.out.join('\n')
const steps = (): string[] => service.calls.filter((call) => call === 'start' || call === 'stop')

function inStore<T>(run: (db: ReturnType<typeof openStore>['db']) => T): T {
  const store = openStore(world.dataDir, { keys: dbKeyStoreOf(keyStore) })
  try {
    return run(store.db)
  } finally {
    store.db.close()
  }
}
const count = (table = 'observations'): number => inStore((db) => db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n)
const live = (): void => inStore((db) => {
  upsertProject(db, { key: 'app', kind: 'path', displayName: 'My App' }, 1)
  upsertSession(db, { host: 'claude-code', hostSessionId: 'live-1', projectKey: 'app', cwd: '/w', occurredAt: 1 })
})
const backups = (): string[] => (existsSync(join(world.dataDir, 'backups')) ? readdirSync(join(world.dataDir, 'backups')) : [])

test('arguments: the one-step form, the two-step form and undo', () => {
  const parse = (...argv: string[]) => parseImportArgs(['import', 'claude-mem', ...argv])
  expect(parseImportArgs(['status'])).toBeNull()
  expect(parse()).toEqual({ ok: true, value: { command: 'run', db: null, yes: false } })
  expect(parse('/a/cm.db', '--yes')).toEqual({ ok: true, value: { command: 'run', db: '/a/cm.db', yes: true } })
  expect(parse('--undo')).toEqual({ ok: true, value: { command: 'undo', yes: false } })
  expect(parse('/a/cm.db', '--plan', '/a/map.json')).toEqual({ ok: true, value: { command: 'plan', db: '/a/cm.db', mapping: '/a/map.json' } })
  expect(parse('--apply', 'map.json', '--yes')).toEqual({ ok: true, value: { command: 'apply', db: null, mapping: 'map.json', yes: true } })
  for (const bad of [['--plan'], ['--plan', '--yes'], ['--plan', 'm.json', '--apply', 'm.json'], ['a.db', 'b.db'], ['--undo', 'a.db'], ['--undo', '--plan', 'm.json'], ['--nope']]) {
    expect(parse(...bad)).toMatchObject({ ok: false, error: expect.stringContaining('usage: kinfold import claude-mem') })
  }
  expect(parseImportArgs(['import', 'other'])).toMatchObject({ ok: false })
  expect(USAGE).toContain('import     claude-mem')
})

test('one command finds the database, says what goes where, stops the daemon, backs up, imports and starts the daemon', async () => {
  live()
  const before = createHash('sha256').update(readFileSync(dbPath)).digest('hex')
  expect(await runImportCommand(env({}, 'yes'), { ...RUN, yes: false })).toBe(0)
  expect(count()).toBe(10)
  expect(steps()).toEqual(['stop', 'start'])
  expect(asked).toHaveLength(1)
  expect(text()).toContain(`claude-mem database: ${dbPath}`)
  expect(text()).toContain('app: 4 memories, into My App (already in Kinfold)')
  expect(text()).toContain('tool: 4 memories, into tool (new)')
  expect(text()).toContain('memories: 10 added')
  expect(text()).toContain('summaries: 3 added, 1 earlier version folded into them')
  expect(text()).toContain('1 left out: no title and no narrative')
  expect(text()).toContain('kinfold import claude-mem --undo')
  expect(backups()).toHaveLength(1)
  expect(readArchive(join(world.dataDir, 'backups', backups()[0]!)).manifest.encrypted).toBe(true)
  expect(createHash('sha256').update(readFileSync(dbPath)).digest('hex')).toBe(before)
})

test('anything but yes writes nothing and never stops the daemon', async () => {
  expect(await runImportCommand(env({}, 'y'), { ...RUN, yes: false })).toBe(1)
  expect(text()).toContain('nothing was imported')
  expect(steps()).toEqual([])
  expect(count()).toBe(0)
})

test('with no terminal it needs --yes', async () => {
  const io = { ...env().io, interactive: false }
  expect(await runImportCommand(env({ io }), { ...RUN, yes: false })).toBe(1)
  expect(text()).toContain('--yes')
  expect(steps()).toEqual([])
})

test('an empty store is imported into without a backup of nothing', async () => {
  expect(await runImportCommand(env(), RUN)).toBe(0)
  expect(backups()).toEqual([])
})

test('the database is found where claude-mem was told to keep it', async () => {
  const elsewhere = join(world.root, 'elsewhere')
  mkdirSync(elsewhere)
  buildClaudeMemFixture(join(elsewhere, 'claude-mem.db'))
  rmSync(dbPath)
  writeFileSync(join(cmDir, 'settings.json'), JSON.stringify({ CLAUDE_MEM_DATA_DIR: elsewhere }))
  expect(await runImportCommand(env(), RUN)).toBe(0)
  expect(text()).toContain(join(elsewhere, 'claude-mem.db'))
  rmSync(join(cmDir, 'settings.json'))
  world.out.length = 0
  expect(await runImportCommand(env({ envVars: { CLAUDE_MEM_DATA_DIR: elsewhere } }), RUN)).toBe(0)
  expect(text()).toContain(join(elsewhere, 'claude-mem.db'))
})

test('no database, or one it cannot read, is said plainly and the daemon keeps running', async () => {
  expect(await runImportCommand(env(), { ...RUN, db: 'nope.db' })).toBe(1)
  expect(text()).toContain(`no claude-mem database at ${join(world.cwd, 'nope.db')}`)
  const older = new Database(join(world.root, 'older.db'))
  older.exec('CREATE TABLE memories (x)')
  older.close(false)
  expect(await runImportCommand(env(), { ...RUN, db: join(world.root, 'older.db') })).toBe(1)
  expect(text()).toContain('no sdk_sessions table; update claude-mem')
  expect(steps()).toEqual([])
})

test('without an installed Kinfold it says to install, and makes no store', async () => {
  const empty = join(world.root, 'nowhere')
  mkdirSync(empty)
  expect(await runImportCommand(env({ dataDir: empty }), RUN)).toBe(1)
  expect(text()).toContain('kinfold install')
  expect(existsSync(join(empty, DB_FILE))).toBe(false)
})

test('a conversion or restore that was cut short stops it before anything is touched', async () => {
  writeFileSync(maintenancePath(join(world.dataDir, DB_FILE)), '{}')
  expect(await runImportCommand(env(), RUN)).toBe(1)
  expect(text()).toContain('kinfold key resume')
  expect(steps()).toEqual([])
})

test('the daemon is started again when the import fails', async () => {
  live()
  // The backup cannot be written: a file is where its folder goes.
  writeFileSync(join(world.dataDir, 'backups'), 'in the way')
  expect(await runImportCommand(env(), RUN)).toBe(1)
  expect(steps()).toEqual(['stop', 'start'])
  expect(count()).toBe(0)
})

test('a daemon no service manages makes it refuse, and is left alone', async () => {
  const fetch: InstallEnv['fetch'] = async () => Response.json({ ok: true, version: '0', schemaVersion: 1 })
  service = fakeService({ running: false })
  expect(await runImportCommand(env({ fetch }), RUN)).toBe(1)
  expect(text()).toContain('a daemon still answers')
  expect(steps()).toEqual([])
  expect(count()).toBe(0)
})

test('Ctrl-C keeps what was copied, starts the daemon, and the next run finishes the rest', async () => {
  const source = new Database(dbPath)
  insertRows(source, 'user_prompts', Array.from({ length: 2_500 }, (_, index) => ({ content_session_id: 'c-app', prompt_number: index + 10, prompt_text: `prompt ${index}`, created_at_epoch: 1_780_000_000_000 + index })))
  source.close(false)
  const listeners = process.listenerCount('SIGINT')
  const progress = (line: string): void => {
    if (line.startsWith('prompts')) process.emit('SIGINT')
  }
  expect(await runImportCommand(env(), RUN, { progress })).toBe(130)
  expect(process.listenerCount('SIGINT')).toBe(listeners)
  expect(text()).toContain('stopped')
  expect(steps()).toEqual(['stop', 'start'])
  expect(count('prompts')).toBe(1_000)
  expect(await runImportCommand(env(), RUN)).toBe(0)
  expect(count('prompts')).toBe(2_506)
  expect(count()).toBe(10)
})

test('a run that was killed left the daemon stopped: the next one starts it', async () => {
  service = fakeService({ running: false })
  writeFileSync(join(world.dataDir, PAUSED_FILE), '999999999\n')
  expect(await runImportCommand(env(), RUN)).toBe(0)
  expect(steps()).toEqual(['start'])
  expect(text()).toContain('daemon: started again')
  expect(existsSync(join(world.dataDir, PAUSED_FILE))).toBe(false)
})

test('it does not run beside an install or update', async () => {
  writeFileSync(join(world.dataDir, UPDATE_LOCK_FILE), `${process.ppid}\n${Date.now()}\n`)
  expect(await runImportCommand(env(), RUN)).toBe(1)
  expect(text()).toContain('an install, update or another import is running')
  expect(steps()).toEqual([])
})

test('--undo finds memories imported into sessions Kinfold already had', async () => {
  inStore((db) => {
    upsertProject(db, { key: 'app', kind: 'path', displayName: 'My App' }, 1)
    for (const [host, id] of [['claude-code', 'c-app'], ['claude-code', 'c-feat'], ['claude-code', 'c-nocwd'], ['opencode', 'c-oc'], ['claude-code', 'c-nomem'], ['claude-code', 'claude-mem:m-orphan']] as const) {
      upsertSession(db, { host, hostSessionId: id, projectKey: 'app', cwd: '/w', occurredAt: 1 })
    }
  })
  await runImportCommand(env(), RUN)
  expect(count()).toBe(10)
  expect(await runImportCommand(env(), { command: 'undo', yes: true })).toBe(0)
  expect(count()).toBe(0)
  expect(count('sessions')).toBe(6)
})

test('--undo asks, removes only what was imported, and starts the daemon again', async () => {
  live()
  await runImportCommand(env(), RUN)
  world.out.length = 0
  asked.length = 0
  expect(await runImportCommand(env({}, 'no'), { command: 'undo', yes: false })).toBe(1)
  expect(count()).toBe(10)
  expect(await runImportCommand(env({}, 'yes'), { command: 'undo', yes: false })).toBe(0)
  expect(text()).toContain('10 memories, 3 summaries, 6 prompts and 6 sessions')
  expect(count()).toBe(0)
  expect(count('sessions')).toBe(1)
  expect(steps()).toEqual(['stop', 'start', 'stop', 'start'])
  world.out.length = 0
  expect(await runImportCommand(env(), { command: 'undo', yes: true })).toBe(0)
  expect(text()).toContain('nothing imported from claude-mem')
  expect(steps()).toHaveLength(4)
})

test('--plan writes a mapping that --apply accepts, and never overwrites a file', async () => {
  const mapping = join(world.cwd, 'mapping.json')
  expect(await runImportCommand(env(), { command: 'plan', db: null, mapping: 'mapping.json' })).toBe(0)
  const mem = openClaudeMem(dbPath)
  try {
    expect(parseMapping(readFileSync(mapping, 'utf8'), mem).ok).toBe(true)
  } finally {
    mem.close()
  }
  expect(await runImportCommand(env(), { command: 'plan', db: null, mapping })).toBe(1)
  expect(text()).toContain('already exists')
  const edited = JSON.parse(readFileSync(mapping, 'utf8')) as { projects: Array<{ name: string; skip: boolean }> }
  writeFileSync(mapping, JSON.stringify({ ...edited, projects: edited.projects.map((entry) => ({ ...entry, skip: entry.name === 'tool' })) }))
  expect(await runImportCommand(env(), { command: 'apply', db: null, mapping, yes: true })).toBe(0)
  expect(count()).toBe(7)
  expect(text()).toContain('4 left out: project skipped in the mapping')
})

test('--apply refuses a mapping that fails its checks, before the daemon is stopped', async () => {
  const mapping = join(world.cwd, 'mapping.json')
  writeFileSync(mapping, '{ "broken": ')
  expect(await runImportCommand(env(), { command: 'apply', db: null, mapping, yes: true })).toBe(1)
  expect(text()).toContain('not valid JSON at line 1')
  expect(await runImportCommand(env(), { command: 'apply', db: null, mapping: 'gone.json', yes: true })).toBe(1)
  expect(text()).toContain(`no mapping file at ${join(world.cwd, 'gone.json')}`)
  expect(steps()).toEqual([])
})

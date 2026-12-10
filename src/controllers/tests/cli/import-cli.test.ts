import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { USAGE } from '../../install/args'
import { type ImportCliEnv, parseImportArgs, runImportCommand } from '../../cli/import-cli'
import { parseMapping } from '../../../resources/import-claude-mem/plan'
import { openClaudeMem } from '../../../resources/import-claude-mem/read'
import { templateStore } from '../../../resources/tests/backup/store-templates.test-support'
import { buildClaudeMemFixture } from '../../../resources/tests/import-claude-mem/fixture.test-support'
import { openStore } from '../../../resources/store/db'

let root: string
let dataDir: string
let dbPath: string
let lines: string[]
let progress: string[]
let fetched: string[]
let daemonUp: boolean
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kinfold-import-cli-'))
  dataDir = join(root, 'data')
  templateStore('plain', dataDir)
  dbPath = join(root, 'claude-mem.db')
  buildClaudeMemFixture(dbPath)
  lines = []
  progress = []
  fetched = []
  daemonUp = false
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const env = (overrides: Partial<ImportCliEnv> = {}): ImportCliEnv => ({
  dataDir,
  platform: 'darwin',
  uid: 501,
  now: () => Date.UTC(2026, 11, 10),
  out: (line) => lines.push(line),
  progress: (line) => progress.push(line),
  io: { interactive: false, ask: async () => '' },
  fetch: (async (url: string) => {
    fetched.push(url)
    if (!daemonUp) throw new TypeError('connection refused')
    return Response.json({ ok: true })
  }) as ImportCliEnv['fetch'],
  ...overrides,
})

const observations = (): number => {
  const store = openStore(dataDir)
  try {
    return store.db.query<{ n: number }, []>('SELECT count(*) AS n FROM observations').get()!.n
  } finally {
    store.db.close()
  }
}

test('arguments: one database, exactly one of --plan and --apply, absolute paths', () => {
  expect(parseImportArgs(['status'])).toBeNull()
  expect(parseImportArgs(['import', 'claude-mem', '/a/cm.db', '--plan', '/a/map.json'])).toEqual({ ok: true, value: { command: 'plan', db: '/a/cm.db', mapping: '/a/map.json', yes: false } })
  expect(parseImportArgs(['import', 'claude-mem', '/a/cm.db', '--apply', '/a/map.json', '--yes'])).toEqual({ ok: true, value: { command: 'apply', db: '/a/cm.db', mapping: '/a/map.json', yes: true } })
  expect(parseImportArgs(['import', 'claude-mem', '--plan', '/a/map.json'])).toMatchObject({ ok: false })
  expect(parseImportArgs(['import', 'claude-mem', '/a/cm.db'])).toMatchObject({ ok: false })
  expect(parseImportArgs(['import', 'claude-mem', '/a/cm.db', '--plan', '/a/m.json', '--apply', '/a/m.json'])).toMatchObject({ ok: false })
  expect(parseImportArgs(['import', 'claude-mem', 'cm.db', '--plan', '/a/m.json'])).toEqual({ ok: false, error: 'kinfold import: cm.db is not an absolute path' })
  expect(parseImportArgs(['import', 'claude-mem', '/a/cm.db', '--apply', 'm.json'])).toEqual({ ok: false, error: 'kinfold import: m.json is not an absolute path' })
  expect(parseImportArgs(['import', 'other', '/a/cm.db', '--plan', '/a/m.json'])).toMatchObject({ ok: false })
  expect(USAGE).toContain('import     claude-mem <db> --plan <mapping.json> | --apply <mapping.json> [--yes]')
})

test('--plan writes a mapping apply accepts, prints a row per project, and never overwrites a file', async () => {
  const mapping = join(root, 'mapping.json')
  expect(await runImportCommand(env(), { command: 'plan', db: dbPath, mapping, yes: false })).toBe(0)
  const mem = openClaudeMem(dbPath)
  try {
    expect(parseMapping(readFileSync(mapping, 'utf8'), mem).ok).toBe(true)
  } finally {
    mem.close()
  }
  expect(lines.some((line) => line.startsWith('app ') && line.includes('rule 4'))).toBe(true)
  lines = []
  expect(await runImportCommand(env(), { command: 'plan', db: dbPath, mapping, yes: false })).toBe(1)
  expect(lines.join('\n')).toContain('already exists')
})

test('--apply refuses while a daemon answers, and writes nothing', async () => {
  const mapping = join(root, 'mapping.json')
  await runImportCommand(env(), { command: 'plan', db: dbPath, mapping, yes: false })
  writeFileSync(join(dataDir, 'daemon.json'), JSON.stringify({ pid: process.pid, port: 37811 }))
  writeFileSync(join(dataDir, 'daemon.token'), 'a'.repeat(64))
  daemonUp = true
  lines = []
  expect(await runImportCommand(env(), { command: 'apply', db: dbPath, mapping, yes: true })).toBe(1)
  expect(fetched).toEqual(['http://127.0.0.1:37811/health'])
  expect(lines.join('\n')).toContain('launchctl bootout gui/501/dev.kinfold.daemon')
  expect(observations()).toBe(0)
})

test('--apply --yes with no daemon writes the memory and prints the report', async () => {
  const mapping = join(root, 'mapping.json')
  await runImportCommand(env(), { command: 'plan', db: dbPath, mapping, yes: false })
  lines = []
  expect(await runImportCommand(env(), { command: 'apply', db: dbPath, mapping, yes: true })).toBe(0)
  expect(observations()).toBe(10)
  const text = lines.join('\n')
  expect(text).toContain('will write 6 sessions, 6 prompts, 11 observations and 4 summaries')
  expect(text).toContain('observations: read 11, imported 10, duplicates 0')
  expect(text).toContain('skipped observations: 1 (no title and no narrative)')
  expect(progress.some((line) => line.startsWith('observations '))).toBe(true)
})

test('--apply without --yes and with no terminal asks for --yes and writes nothing', async () => {
  const mapping = join(root, 'mapping.json')
  await runImportCommand(env(), { command: 'plan', db: dbPath, mapping, yes: false })
  lines = []
  expect(await runImportCommand(env(), { command: 'apply', db: dbPath, mapping, yes: false })).toBe(1)
  expect(lines.join('\n')).toContain('--yes')
  expect(observations()).toBe(0)
})

test('--apply refuses a data folder with no store and a mapping that fails its checks', async () => {
  const mapping = join(root, 'mapping.json')
  await runImportCommand(env(), { command: 'plan', db: dbPath, mapping, yes: false })
  const empty = join(root, 'nowhere')
  mkdirSync(empty)
  lines = []
  expect(await runImportCommand(env({ dataDir: empty }), { command: 'apply', db: dbPath, mapping, yes: true })).toBe(1)
  expect(existsSync(join(empty, 'memory.db'))).toBe(false)
  writeFileSync(mapping, '{ "broken": ')
  lines = []
  expect(await runImportCommand(env(), { command: 'apply', db: dbPath, mapping, yes: true })).toBe(1)
  expect(lines.join('\n')).toContain('not valid JSON at line 1')
})

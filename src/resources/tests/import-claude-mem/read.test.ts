import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openClaudeMem } from '../../import-claude-mem/read'
import { FIXTURE_OBSERVATIONS, FIXTURE_PROMPTS, FIXTURE_SESSIONS, FIXTURE_SUMMARIES, T, buildClaudeMemFixture, fixtureObservation, insertRows } from './fixture.test-support'

let root: string
let path: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kinfold-cm-read-'))
  path = join(root, 'claude-mem.db')
  buildClaudeMemFixture(path)
})
afterEach(() => {
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(join(root, `ro.db${suffix}`))) chmodSync(join(root, `ro.db${suffix}`), 0o644)
  rmSync(root, { recursive: true, force: true })
})

const sha = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex')

describe('claude-mem reader', () => {
  test('counts per table match the fixture, plus one stand-in session', () => {
    const mem = openClaudeMem(path)
    try {
      expect(mem.sessions()).toHaveLength(FIXTURE_SESSIONS.length + 1)
      expect([...mem.observations()]).toHaveLength(FIXTURE_OBSERVATIONS.length)
      expect([...mem.summaries()]).toHaveLength(FIXTURE_SUMMARIES.length)
      expect([...mem.prompts()]).toHaveLength(FIXTURE_PROMPTS.length)
    } finally {
      mem.close()
    }
  })

  test('a memory session with no session row becomes a stand-in spanning its rows', () => {
    const mem = openClaudeMem(path)
    try {
      const standIns = mem.sessions().filter((session) => session.standIn)
      expect(standIns).toEqual([{
        memorySessionId: 'm-orphan', contentSessionId: '', host: 'claude-code', hostSessionId: 'claude-mem:m-orphan', cwd: '',
        project: 'tool', startedAt: T + 5_000, endedAt: T + 7_000, lastAt: T + 7_000, standIn: true,
      }])
    } finally {
      mem.close()
    }
  })

  test('real sessions keep their host, cwd and times, and take the project most of their memory has', () => {
    const mem = openClaudeMem(path)
    try {
      const byId = new Map(mem.sessions().map((session) => [session.hostSessionId, session]))
      expect(byId.get('c-oc')).toMatchObject({ host: 'opencode', cwd: '/w/app', project: 'app', standIn: false })
      expect(byId.get('c-nocwd')).toMatchObject({ host: 'claude-code', cwd: '', project: 'tool', startedAt: T + 2_000, endedAt: T + 2_500 })
      // Two of its observations are app/feature-x, one was merged into app.
      expect(byId.get('c-feat')).toMatchObject({ project: 'app/feature-x', endedAt: null, lastAt: T + 1_400 })
      expect(byId.get('c-nomem')).toMatchObject({ memorySessionId: '', project: 'app', lastAt: T + 4_010 })
    } finally {
      mem.close()
    }
  })

  test('an observation reports the project claude-mem merged it into, its files joined, bad JSON as empty', () => {
    const mem = openClaudeMem(path)
    try {
      const all = [...mem.observations()]
      expect(all.find((row) => row.title === 'Legacy note')?.project).toBe('app')
      expect(all.find((row) => row.title === 'Renamed note')).toMatchObject({ project: 'old-name', model: null })
      expect(all.find((row) => row.title === 'App boots')).toMatchObject({ facts: ['boots fast'], files: ['a.ts', 'b.ts'], promptNumber: 1, model: 'claude-sonnet-4-6', occurredAt: T + 100 })
      expect(all.find((row) => row.title === 'Tool bug')?.facts).toEqual([])
      expect(all.find((row) => row.title === 'Feature X added')?.subtitle).toBe('with a flag')
    } finally {
      mem.close()
    }
  })

  test('summaries and prompts read across with their nulls', () => {
    const mem = openClaudeMem(path)
    try {
      const summaries = [...mem.summaries()]
      expect(summaries.find((row) => row.request === 'Add X')).toMatchObject({ memorySessionId: 'm-feat', promptNumber: null })
      expect(summaries.find((row) => row.notes === 'Fast box')).toMatchObject({ investigated: 'The boot path', nextSteps: 'Ship', occurredAt: T + 400 })
      expect([...mem.prompts()][0]).toEqual({ contentSessionId: 'c-app', promptNumber: 1, text: 'boot the app', occurredAt: T + 10 })
    } finally {
      mem.close()
    }
  })

  test('projects() lists every name memory lands under, a merge target with no rows of its own included, with folders', () => {
    const mem = openClaudeMem(path)
    try {
      expect(mem.projects()).toEqual([
        { name: 'app', observations: 4, sessions: 3, summaries: 2, prompts: 4, folders: ['/w/app'] },
        { name: 'tool', observations: 4, sessions: 2, summaries: 1, prompts: 0, folders: [] },
        { name: 'app/feature-x', observations: 2, sessions: 1, summaries: 1, prompts: 2, folders: ['/w/feature-x'] },
        { name: 'old-name', observations: 1, sessions: 0, summaries: 0, prompts: 0, folders: [] },
      ])
    } finally {
      mem.close()
    }
  })

  test('a file without one of the four tables is refused by name', () => {
    const other = join(root, 'partial.db')
    buildClaudeMemFixture(other, { omit: 'session_summaries' })
    expect(() => openClaudeMem(other)).toThrow('claude-mem database has no session_summaries table; update claude-mem and start it once, so it brings its database up to date, then import')
  })

  test('a 0444 copy with its -wal and -shm beside it opens, and rows still in the -wal are read', () => {
    const writer = new Database(path)
    writer.exec('PRAGMA wal_autocheckpoint = 0')
    insertRows(writer, 'observations', [fixtureObservation({ memory_session_id: 'm-app', project: 'app', type: 'discovery', title: 'Only in the wal', created_at_epoch: T + 800 })])
    for (const suffix of ['', '-wal', '-shm']) copyFileSync(`${path}${suffix}`, join(root, `ro.db${suffix}`))
    writer.close(false)
    for (const suffix of ['', '-wal', '-shm']) chmodSync(join(root, `ro.db${suffix}`), 0o444)
    const mem = openClaudeMem(join(root, 'ro.db'))
    try {
      expect([...mem.observations()].map((row) => row.title)).toContain('Only in the wal')
    } finally {
      mem.close()
    }
  })

  test('a 0444 WAL-mode file alone in a read-only folder opens, as a .backup copy is laid out', () => {
    const dir = join(root, 'alone')
    const writer = new Database(path)
    writer.exec(`VACUUM INTO '${join(root, 'vacuumed.db')}'`)
    writer.close(false)
    // .backup of a WAL database keeps the WAL flag in the header, with no -wal or -shm beside it.
    const copy = new Database(join(root, 'vacuumed.db'))
    copy.exec('PRAGMA journal_mode = WAL')
    copy.close(false)
    Bun.spawnSync(['mkdir', dir])
    copyFileSync(join(root, 'vacuumed.db'), join(dir, 'claude-mem.db'))
    expect(existsSync(join(dir, 'claude-mem.db-wal'))).toBe(false)
    chmodSync(join(dir, 'claude-mem.db'), 0o444)
    chmodSync(dir, 0o555)
    try {
      const mem = openClaudeMem(join(dir, 'claude-mem.db'))
      try {
        expect([...mem.observations()]).toHaveLength(FIXTURE_OBSERVATIONS.length)
      } finally {
        mem.close()
      }
    } finally {
      chmodSync(dir, 0o755)
      chmodSync(join(dir, 'claude-mem.db'), 0o644)
    }
  })

  test('reading never changes the file', () => {
    const before = [sha(path), existsSync(`${path}-wal`) ? sha(`${path}-wal`) : null]
    const mem = openClaudeMem(path)
    mem.sessions()
    ;[...mem.observations()]
    ;[...mem.summaries()]
    ;[...mem.prompts()]
    mem.projects()
    mem.close()
    expect([sha(path), existsSync(`${path}-wal`) ? sha(`${path}-wal`) : null]).toEqual(before)
  })
})

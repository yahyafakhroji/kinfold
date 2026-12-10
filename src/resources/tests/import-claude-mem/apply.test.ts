import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { type TempStore, openTempStore } from '../observer/test-support'
import { ImportRefused, applyMapping, importedSessionIds } from '../../import-claude-mem/apply'
import { mapType } from '../../import-claude-mem/types-map'
import { type Mapping, planMapping } from '../../import-claude-mem/plan'
import { type ClaudeMem, openClaudeMem } from '../../import-claude-mem/read'
import { backfillRoots, registerProject } from '../../store/project-merge'
import { upsertProject, upsertSession } from '../../store/writes'
import type { GitRunner } from '../../store/project-key'
import { T, buildClaudeMemFixture } from './fixture.test-support'

const ROOT = 'a'.repeat(40)
const SHARED_ROOT = 'f'.repeat(40)
const NOW = T + 100_000

let temp: TempStore
let mem: ClaudeMem
beforeEach(() => {
  temp = openTempStore('kinfold-cm-apply-')
  buildClaudeMemFixture(join(temp.root, 'claude-mem.db'))
  mem = openClaudeMem(join(temp.root, 'claude-mem.db'))
})
afterEach(() => {
  mem.close()
  temp.cleanup()
})

const db = () => temp.store.db

const git: GitRunner = (cwd, args) => {
  if (cwd !== '/w/app') return null
  if (args.includes('remote.origin.url')) return 'git@github.com:me/app.git'
  if (args.includes('--show-toplevel')) return '/w/app'
  if (args.includes('rev-list')) return ROOT
  return null
}

function mapping(edit: (m: Mapping) => void = () => {}): Mapping {
  const m = planMapping(mem, { git, exists: (path) => path === '/w/app', listDir: () => [], now: NOW, source: 'fixture' })
  edit(m)
  return m
}

const count = (table: string): number => db().query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n
const counts = () => ({ sessions: count('sessions'), prompts: count('prompts'), observations: count('observations'), summaries: count('summaries'), projects: count('projects') })
const observation = (title: string) => db().query<Record<string, string | number | null>, [string]>('SELECT * FROM observations WHERE title = ?').get(title)

describe('claude-mem apply', () => {
  test('imports every row with the mapped project, host, device and evidence', () => {
    const report = applyMapping(db(), mem, mapping(), { now: NOW })
    expect(report.read).toEqual({ sessions: 6, prompts: 6, observations: 11, summaries: 4 })
    expect(report.imported).toEqual({ sessions: 6, prompts: 6, observations: 10, summaries: 3 })
    expect(report.duplicates).toEqual({ sessions: 0, prompts: 0, observations: 0, summaries: 1 })
    expect(report.skipped).toEqual([{ table: 'observations', reason: 'no title and no narrative', count: 1 }])
    expect(counts()).toEqual({ sessions: 6, prompts: 6, observations: 10, summaries: 3, projects: 3 })
    expect(db().query<{ device: string }, []>('SELECT DISTINCT device FROM sessions').all()).toEqual([{ device: 'local' }])
    expect(db().query<{ evidence: string }, []>('SELECT DISTINCT evidence FROM observations').all()).toEqual([{ evidence: 'interpretation' }])
    expect(observation('Legacy note')?.project_key).toBe('github.com/me/app')
    expect(observation('Renamed note')).toMatchObject({ project_key: 'old-name', observer_model: 'claude-mem', occurred_at: T + 300 })
    expect(observation('App boots')).toMatchObject({ files: '["a.ts","b.ts"]', facts: '["boots fast"]', host: 'claude-code', observer_model: 'claude-sonnet-4-6' })
    expect(observation('Feature X added')?.narrative).toBe('Added X.\n\nwith a flag')
    const standIn = db().query<Record<string, string | number | null>, []>("SELECT * FROM sessions WHERE host_session_id = 'claude-mem:m-orphan'").get()
    expect(standIn).toMatchObject({ host: 'claude-code', cwd: '', project_key: 'tool', started_at: T + 5_000, last_event_at: T + 7_000, ended_at: T + 7_000 })
    expect(db().query<{ host: string }, []>("SELECT host FROM sessions WHERE host_session_id = 'c-oc'").get()?.host).toBe('opencode')
    expect(report.byProject).toEqual([
      { key: 'github.com/me/app', observations: 6 },
      { key: 'tool', observations: 3 },
      { key: 'old-name', observations: 1 },
    ])
    expect(importedSessionIds(db())).toBe(6)
  })

  test('types map to Kinfold\'s seven', () => {
    applyMapping(db(), mem, mapping(), { now: NOW })
    expect(observation('Broken type')?.type).toBe('discovery')
    expect(observation('Tool bug')?.type).toBe('problem')
    expect(mapType('fix-applied')).toBe('bugfix')
    expect(mapType('milestone')).toBe('change')
    expect(mapType('security_alert')).toBe('problem')
    expect(mapType('refactor')).toBe('refactor')
    expect(mapType('whatever')).toBe('discovery')
  })

  test('an empty title takes the narrative\'s first line; empty both is skipped and counted', () => {
    const report = applyMapping(db(), mem, mapping(), { now: NOW })
    expect(observation('First line')?.narrative).toBe('First line\nsecond line')
    expect(observation('')).toBeNull()
    expect(report.skipped).toContainEqual({ table: 'observations', reason: 'no title and no narrative', count: 1 })
  })

  test('summaries keep investigated and notes in learned, labelled; a null prompt number takes the session\'s last; a repeat merges', () => {
    applyMapping(db(), mem, mapping(), { now: NOW })
    const rows = db().query<Record<string, string | number | null>, []>(
      'SELECT s.host_session_id AS session, m.prompt_number, m.request, m.learned, m.completed, m.next_steps, m.revision, m.scanned_version FROM summaries m JOIN sessions s ON s.id = m.session_id ORDER BY m.id',
    ).all()
    expect(rows).toEqual([
      { session: 'c-app', prompt_number: 1, request: 'Boot the app', learned: 'It boots\n\nInvestigated: The boot path\n\nNotes: Fast box', completed: 'Booted twice', next_steps: 'Ship', revision: 2, scanned_version: 0 },
      { session: 'c-feat', prompt_number: 2, request: 'Add X', learned: '', completed: '', next_steps: '', revision: 1, scanned_version: 0 },
      { session: 'claude-mem:m-orphan', prompt_number: 1, request: 'Orphan request', learned: '', completed: '', next_steps: '', revision: 1, scanned_version: 0 },
    ])
  })

  test('prompts are written with scanned_version 0 and a re-run adds nothing', () => {
    applyMapping(db(), mem, mapping(), { now: NOW })
    expect(db().query<{ v: number }, []>('SELECT DISTINCT scanned_version AS v FROM prompts').all()).toEqual([{ v: 0 }])
    expect(db().query<{ v: number }, []>('SELECT DISTINCT scanned_version AS v FROM observations').all()).toEqual([{ v: 0 }])
    const before = counts()
    const revisions = db().query<{ r: number }, []>('SELECT sum(revision) AS r FROM summaries').get()
    const again = applyMapping(db(), mem, mapping(), { now: NOW + 1 })
    expect(again.imported).toEqual({ sessions: 0, prompts: 0, observations: 0, summaries: 0 })
    expect(again.duplicates).toEqual({ sessions: 6, prompts: 6, observations: 10, summaries: 4 })
    expect(counts()).toEqual(before)
    expect(db().query<{ r: number }, []>('SELECT sum(revision) AS r FROM summaries').get()).toEqual(revisions)
  })

  test('a partial apply continues', () => {
    let calls = 0
    expect(() => applyMapping(db(), mem, mapping(), {
      now: NOW,
      batch: 2,
      progress: () => {
        calls += 1
        if (calls === 8) throw new Error('killed')
      },
    })).toThrow('killed')
    const partial = counts()
    expect(partial.observations + partial.prompts + partial.summaries).toBeLessThan(6 + 10 + 3)
    applyMapping(db(), mem, mapping(), { now: NOW, batch: 2 })
    expect(counts()).toEqual({ sessions: 6, prompts: 6, observations: 10, summaries: 3, projects: 3 })
    expect(db().query<{ r: number }, []>('SELECT sum(revision) AS r FROM summaries').get()?.r).toBe(4)
  })

  test('skipped projects write nothing', () => {
    const report = applyMapping(db(), mem, mapping((m) => {
      m.projects.find((p) => p.name === 'tool')!.skip = true
    }), { now: NOW })
    expect(db().query<{ n: number }, []>("SELECT count(*) AS n FROM observations WHERE project_key = 'tool'").get()?.n).toBe(0)
    expect(db().query<{ n: number }, []>("SELECT count(*) AS n FROM projects WHERE key = 'tool'").get()?.n).toBe(0)
    expect(counts()).toMatchObject({ sessions: 4, observations: 7, summaries: 2 })
    expect(report.skipped).toContainEqual({ table: 'observations', reason: 'project skipped in the mapping', count: 4 })
    expect(report.skipped).toContainEqual({ table: 'sessions', reason: 'project skipped in the mapping', count: 2 })
    expect(report.skipped).toContainEqual({ table: 'summaries', reason: 'session not imported', count: 1 })
  })

  test('projects keep the mapping through the daemon\'s start', () => {
    // tool goes to a git key with no first commit: the daemon's backfill gives it one, and must still merge nothing.
    applyMapping(db(), mem, mapping((m) => {
      m.projects.find((p) => p.name === 'tool')!.into = { key: 'github.com/me/tool', kind: 'git-remote', displayName: 'tool', rootCommit: null }
    }), { now: NOW })
    const projects = () => db().query<{ key: string; aliases: string; root: string | null; held: number; into: string | null }, []>(
      'SELECT key, aliases, root_commit AS root, merge_held AS held, merged_into AS "into" FROM projects ORDER BY key',
    ).all()
    expect(projects()).toEqual([
      { key: 'github.com/me/app', aliases: '["app","app/feature-x"]', root: ROOT, held: 1, into: null },
      { key: 'github.com/me/tool', aliases: '["tool"]', root: null, held: 1, into: null },
      { key: 'old-name', aliases: '["old-name"]', root: null, held: 1, into: null },
    ])
    const before = projects()
    const keysBefore = db().query<{ key: string }, []>('SELECT project_key AS key FROM observations ORDER BY id').all()
    backfillRoots(db(), () => SHARED_ROOT, NOW + 1)
    registerProject(db(), { key: 'github.com/me/app-fork', kind: 'git-remote', displayName: 'app-fork', rootCommit: ROOT }, NOW + 2)
    registerProject(db(), { key: 'github.com/me/shared', kind: 'git-remote', displayName: 'shared', rootCommit: SHARED_ROOT }, NOW + 3)
    expect(db().query<{ n: number }, []>('SELECT count(*) AS n FROM project_merges').get()?.n).toBe(0)
    expect(projects().filter((row) => before.some((b) => b.key === row.key)).map(({ key, into, held }) => ({ key, into, held })))
      .toEqual(before.map(({ key, into, held }) => ({ key, into, held })))
    expect(db().query<{ key: string }, []>('SELECT project_key AS key FROM observations ORDER BY id').all()).toEqual(keysBefore)
  })

  test('refuses a store that has other memory', () => {
    upsertProject(db(), { key: 'github.com/me/live', kind: 'git-remote', displayName: 'live' }, NOW)
    upsertSession(db(), { host: 'claude-code', hostSessionId: 'captured-1', projectKey: 'github.com/me/live', cwd: '/w/live', occurredAt: NOW })
    expect(() => applyMapping(db(), mem, mapping(), { now: NOW })).toThrow(ImportRefused)
    expect(count('observations')).toBe(0)
  })
})

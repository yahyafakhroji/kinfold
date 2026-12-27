import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { type TempStore, openTempStore, seedEvent } from '../observer/test-support'
import { Database } from 'bun:sqlite'
import { DAY_MS } from '../../data-control/retention'
import { purge } from '../../data-control/purge'
import { applyMapping } from '../../import-claude-mem/apply'
import { mapType } from '../../import-claude-mem/types-map'
import { type Mapping, planMapping } from '../../import-claude-mem/plan'
import { type ClaudeMem, openClaudeMem } from '../../import-claude-mem/read'
import { countImported } from '../../import-claude-mem/undo'
import { writeDataSettings } from '../../store/data-settings-store'
import { insertObservation } from '../../store/observer-store'
import { backfillRoots, mergeProjects, registerProject } from '../../store/project-merge'
import { insertPrompt, upsertProject, upsertSession } from '../../store/writes'
import type { GitRunner } from '../../store/project-key'
import { T, buildClaudeMemFixture, fixtureObservation, insertRows } from './fixture.test-support'

const ROOT = 'a'.repeat(40)
const SHARED_ROOT = 'f'.repeat(40)
const NOW = T + 100_000
const redact = { hmacKey: 'a'.repeat(64) }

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

const apply = () => applyMapping(db(), mem, mapping(), { now: NOW, redact })

const count = (table: string): number => db().query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n
const counts = () => ({ sessions: count('sessions'), prompts: count('prompts'), observations: count('observations'), summaries: count('summaries'), projects: count('projects') })
const observation = (title: string) => db().query<Record<string, string | number | null>, [string]>('SELECT * FROM observations WHERE title = ?').get(title)

describe('claude-mem apply', () => {
  test('imports every row with the mapped project, host, device and evidence', async () => {
    const report = await applyMapping(db(), mem, mapping(), { now: NOW, redact })
    expect(report.read).toEqual({ sessions: 6, prompts: 6, observations: 11, summaries: 4 })
    expect(report.imported).toEqual({ sessions: 6, prompts: 6, observations: 10, summaries: 3 })
    expect(report.duplicates).toEqual({ sessions: 0, prompts: 0, observations: 0, summaries: 0 })
    expect(report.folded).toBe(1)
    expect(report.skipped).toEqual([{ table: 'observations', reason: 'no title and no narrative', count: 1 }])
    expect(counts()).toEqual({ sessions: 6, prompts: 6, observations: 10, summaries: 3, projects: 3 })
    expect(db().query<{ device: string }, []>('SELECT DISTINCT device FROM sessions').all()).toEqual([{ device: 'local' }])
    expect(db().query<{ evidence: string }, []>('SELECT DISTINCT evidence FROM observations').all()).toEqual([{ evidence: 'interpretation' }])
    expect(observation('Legacy note')?.project_key).toBe('github.com/me/app')
    expect(observation('Renamed note')).toMatchObject({ project_key: 'old-name', observer_model: 'claude-mem', occurred_at: T + 300 })
    expect(observation('App boots')).toMatchObject({ files: '["a.ts","b.ts"]', facts: '["boots fast"]', host: 'claude-code', observer_model: 'claude-mem (claude-sonnet-4-6)' })
    expect(observation('Feature X added')?.narrative).toBe('Added X.\n\nwith a flag')
    const standIn = db().query<Record<string, string | number | null>, []>("SELECT * FROM sessions WHERE host_session_id = 'claude-mem:m-orphan'").get()
    expect(standIn).toMatchObject({ host: 'claude-code', cwd: '', project_key: 'tool', started_at: T + 5_000, last_event_at: T + 7_000, ended_at: T + 7_000 })
    expect(db().query<{ host: string }, []>("SELECT host FROM sessions WHERE host_session_id = 'c-oc'").get()?.host).toBe('opencode')
    expect(report.byProject).toEqual([
      { key: 'github.com/me/app', name: 'app', observations: 6 },
      { key: 'tool', name: 'tool', observations: 3 },
      { key: 'old-name', name: 'old-name', observations: 1 },
    ])
    expect(countImported(db()).sessions).toBe(6)
  })

  test('types map to Kinfold\'s seven', async () => {
    await applyMapping(db(), mem, mapping(), { now: NOW, redact })
    expect(observation('Broken type')?.type).toBe('discovery')
    expect(observation('Tool bug')?.type).toBe('problem')
    expect(mapType('fix-applied')).toBe('bugfix')
    expect(mapType('milestone')).toBe('change')
    expect(mapType('security_alert')).toBe('problem')
    expect(mapType('refactor')).toBe('refactor')
    expect(mapType('whatever')).toBe('discovery')
  })

  test('an empty title takes the narrative\'s first line; empty both is skipped and counted', async () => {
    const report = await applyMapping(db(), mem, mapping(), { now: NOW, redact })
    expect(observation('First line')?.narrative).toBe('First line\nsecond line')
    expect(observation('')).toBeNull()
    expect(report.skipped).toContainEqual({ table: 'observations', reason: 'no title and no narrative', count: 1 })
  })

  test('summaries keep investigated and notes in learned, labelled; a null prompt number takes the session\'s last; a repeat merges', async () => {
    await applyMapping(db(), mem, mapping(), { now: NOW, redact })
    const rows = db().query<Record<string, string | number | null>, []>(
      'SELECT s.host_session_id AS session, m.prompt_number, m.request, m.learned, m.completed, m.next_steps, m.revision, m.scanned_version FROM summaries m JOIN sessions s ON s.id = m.session_id ORDER BY m.id',
    ).all()
    expect(rows).toEqual([
      { session: 'c-app', prompt_number: 1, request: 'Boot the app', learned: 'It boots\n\nInvestigated: The boot path\n\nNotes: Fast box', completed: 'Booted twice', next_steps: 'Ship', revision: 2, scanned_version: 0 },
      { session: 'c-feat', prompt_number: 2, request: 'Add X', learned: '', completed: '', next_steps: '', revision: 1, scanned_version: 0 },
      { session: 'claude-mem:m-orphan', prompt_number: 1, request: 'Orphan request', learned: '', completed: '', next_steps: '', revision: 1, scanned_version: 0 },
    ])
  })

  test('prompts are written with scanned_version 0 and a re-run adds nothing', async () => {
    await applyMapping(db(), mem, mapping(), { now: NOW, redact })
    expect(db().query<{ v: number }, []>('SELECT DISTINCT scanned_version AS v FROM prompts').all()).toEqual([{ v: 0 }])
    expect(db().query<{ v: number }, []>('SELECT DISTINCT scanned_version AS v FROM observations').all()).toEqual([{ v: 0 }])
    const before = counts()
    const revisions = db().query<{ r: number }, []>('SELECT sum(revision) AS r FROM summaries').get()
    const again = await applyMapping(db(), mem, mapping(), { now: NOW + 1, redact })
    expect(again.imported).toEqual({ sessions: 0, prompts: 0, observations: 0, summaries: 0 })
    expect(again.duplicates).toEqual({ sessions: 6, prompts: 6, observations: 10, summaries: 4 })
    expect(counts()).toEqual(before)
    expect(db().query<{ r: number }, []>('SELECT sum(revision) AS r FROM summaries').get()).toEqual(revisions)
  })

  test('a second run takes in the summary versions and the time claude-mem added since', async () => {
    await apply()
    const source = new Database(join(temp.root, 'claude-mem.db'))
    insertRows(source, 'session_summaries', [{ memory_session_id: 'm-app', project: 'app', completed: 'Booted a third time', prompt_number: 1, created_at_epoch: T + 50_000 }])
    source.close(false)
    mem.close()
    mem = openClaudeMem(join(temp.root, 'claude-mem.db'))
    const again = await apply()
    expect(again.folded).toBe(1)
    const summary = () => db().query("SELECT s.completed, s.request, s.revision FROM summaries s JOIN sessions x ON x.id = s.session_id WHERE x.host_session_id = 'c-app'").all()
    expect(summary()).toEqual([{ completed: 'Booted a third time', request: 'Boot the app', revision: 3 }])
    expect(countImported(db()).summaries).toBe(3)
    expect(db().query<{ at: number }, []>("SELECT last_event_at AS at FROM sessions WHERE host_session_id = 'c-app'").get()!.at).toBe(T + 50_000)
    expect((await apply()).folded).toBe(0)
  })

  test('a project the mapping does not name is left out and counted', async () => {
    const report = await applyMapping(db(), mem, mapping((m) => { m.projects = m.projects.filter((entry) => entry.name !== 'tool') }), { now: NOW, redact })
    expect(report.skipped).toContainEqual({ table: 'observations', reason: 'its project is not in the mapping', count: 4 })
  })

  test('a claude-mem that starts writing while its file is read ends the run', async () => {
    const watched = { ...mem, changed: () => true }
    await expect(applyMapping(db(), watched, mapping(), { now: NOW, redact })).rejects.toThrow('claude-mem started writing')
    expect(counts()).toMatchObject({ sessions: 0, observations: 0 })
  })

  test('stop ends the run after the batch it was asked in, and says so', async () => {
    let batches = 0
    const report = await applyMapping(db(), mem, mapping(), { now: NOW, redact, batch: 2, stop: () => (batches += 1) === 4 })
    expect(report.stopped).toBe(true)
    expect(counts()).toMatchObject({ sessions: 6, prompts: 2, observations: 0, summaries: 0 })
    expect((await applyMapping(db(), mem, mapping(), { now: NOW, redact })).stopped).toBe(false)
    expect(counts()).toMatchObject({ prompts: 6, observations: 10, summaries: 3 })
  })

  test('a partial apply continues', async () => {
    let calls = 0
    await expect(applyMapping(db(), mem, mapping(), {
      now: NOW,
      redact,
      batch: 2,
      progress: () => {
        calls += 1
        if (calls === 8) throw new Error('killed')
      },
    })).rejects.toThrow('killed')
    const partial = counts()
    expect(partial.observations + partial.prompts + partial.summaries).toBeLessThan(6 + 10 + 3)
    await applyMapping(db(), mem, mapping(), { now: NOW, redact, batch: 2 })
    expect(counts()).toEqual({ sessions: 6, prompts: 6, observations: 10, summaries: 3, projects: 3 })
    expect(db().query<{ r: number }, []>('SELECT sum(revision) AS r FROM summaries').get()?.r).toBe(4)
  })

  test('skipped projects write nothing', async () => {
    const report = await applyMapping(db(), mem, mapping((m) => {
      m.projects.find((p) => p.name === 'tool')!.skip = true
    }), { now: NOW, redact })
    expect(db().query<{ n: number }, []>("SELECT count(*) AS n FROM observations WHERE project_key = 'tool'").get()?.n).toBe(0)
    expect(db().query<{ n: number }, []>("SELECT count(*) AS n FROM projects WHERE key = 'tool'").get()?.n).toBe(0)
    expect(counts()).toMatchObject({ sessions: 4, observations: 7, summaries: 2 })
    expect(report.skipped).toContainEqual({ table: 'observations', reason: 'project skipped in the mapping', count: 4 })
    expect(report.skipped).toContainEqual({ table: 'sessions', reason: 'project skipped in the mapping', count: 2 })
    expect(report.skipped).toContainEqual({ table: 'summaries', reason: 'session not imported', count: 1 })
  })

  test('projects keep the mapping through the daemon\'s start', async () => {
    // tool goes to a git key with no first commit: the daemon's backfill gives it one, and must still merge nothing.
    await applyMapping(db(), mem, mapping((m) => {
      m.projects.find((p) => p.name === 'tool')!.into = { key: 'github.com/me/tool', kind: 'git-remote', displayName: 'tool', rootCommit: null }
    }), { now: NOW, redact })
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

  test('imported memory names claude-mem as where it came from', async () => {
    await apply()
    expect(observation('App boots')?.observer_model).toBe('claude-mem (claude-sonnet-4-6)')
    expect(observation('Renamed note')?.observer_model).toBe('claude-mem')
  })
})

describe('claude-mem apply into a store that already has memory', () => {
  const LIVE = 'github.com/me/app'
  const liveProject = () => upsertProject(db(), { key: LIVE, kind: 'git-remote', displayName: 'My App' }, T - 5)
  const liveSession = (hostSessionId: string): number => upsertSession(db(), { host: 'claude-code', hostSessionId, projectKey: LIVE, cwd: '/live', occurredAt: T + 5, device: 'local' })
  const liveObservation = (sessionId: number, title: string, evidence = 'tool-verified'): boolean => insertObservation(db(), {
    projectKey: LIVE, sessionId, host: 'claude-code', promptNumber: 1, type: 'discovery', title, narrative: '', facts: '[]', files: '[]', evidence,
    sourceEventIds: '[]', observerModel: 'haiku', contentHash: `hash-${title}`, occurredAt: T + 6, createdAt: T + 6,
  } as Parameters<typeof insertObservation>[1])
  const titlesOf = (hostSessionId: string): string[] => db().query<{ title: string }, [string]>(
    'SELECT o.title FROM observations o JOIN sessions s ON s.id = o.session_id WHERE s.host_session_id = ? ORDER BY o.id',
  ).all(hostSessionId).map((row) => row.title)

  test('adds to it, and a session Kinfold already has memory of keeps only that memory', async () => {
    liveProject()
    liveObservation(liveSession('c-app'), 'Seen by Kinfold')
    const report = await apply()
    expect(titlesOf('c-app')).toEqual(['Seen by Kinfold'])
    expect(titlesOf('c-feat')).toEqual(['Feature X added', 'Feature X tested', 'Legacy note'])
    expect(report.skipped).toContainEqual({ table: 'observations', reason: 'Kinfold has its own memory of this session', count: 3 })
    expect(report.skipped).toContainEqual({ table: 'summaries', reason: 'Kinfold has its own memory of this session', count: 2 })
    expect(report.skipped).toContainEqual({ table: 'prompts', reason: 'Kinfold has its own memory of this session', count: 2 })
  })

  test('a session whose events still wait for the observer counts as Kinfold\'s own', async () => {
    liveProject()
    seedEvent(temp.store, liveSession('c-app'), { kind: 'tool_result', at: T + 7, tool: { name: 'Bash', output: 'ok' } })
    await apply()
    expect(titlesOf('c-app')).toEqual([])
  })

  test('a session Kinfold captured but never summarised gets the memories, filed under its own prompts by time', async () => {
    liveProject()
    const id = liveSession('c-app')
    for (const [promptNumber, occurredAt] of [[1, T + 150], [2, T + 450]] as const) insertPrompt(db(), { sessionId: id, promptNumber, text: `live ${promptNumber}`, occurredAt })
    const report = await apply()
    const rows = db().query<{ title: string; n: number | null }, [number]>('SELECT title, prompt_number AS n FROM observations WHERE session_id = ? ORDER BY id').all(id)
    expect(rows).toEqual([{ title: 'App boots', n: null }, { title: 'Broken type', n: 1 }, { title: 'Renamed note', n: 1 }])
    expect(db().query<{ text: string }, [number]>('SELECT text FROM prompts WHERE session_id = ? ORDER BY prompt_number').all(id).map((row) => row.text)).toEqual(['live 1', 'live 2'])
    expect(report.skipped).toContainEqual({ table: 'prompts', reason: 'Kinfold has this session\'s prompts', count: 2 })
    expect(db().query<{ n: number; request: string }, [number]>('SELECT prompt_number AS n, request FROM summaries WHERE session_id = ? ORDER BY 1').all(id)).toEqual([{ n: 1, request: 'Boot the app' }, { n: 2, request: '' }])
  })

  test('a project Kinfold knows keeps its name, aliases and merge settings; a new one is held', async () => {
    liveProject()
    await apply()
    const projects = db().query<Record<string, string | number | null>, []>('SELECT key, display_name AS name, aliases, merge_held AS held, root_commit AS root FROM projects ORDER BY key').all()
    expect(projects).toEqual([
      { key: LIVE, name: 'My App', aliases: '[]', held: 0, root: null },
      { key: 'old-name', name: 'old-name', aliases: '["old-name"]', held: 1, root: null },
      { key: 'tool', name: 'tool', aliases: '["tool"]', held: 1, root: null },
    ])
  })

  test('memory goes to the project a key was merged into, or that has the same first commit', async () => {
    registerProject(db(), { key: 'github.com/me/renamed', kind: 'git-remote', displayName: 'renamed', rootCommit: ROOT }, T)
    upsertProject(db(), { key: 'tool', kind: 'path', displayName: 'tool' }, T)
    expect(mergeProjects(db(), 'tool', 'github.com/me/renamed', T, { dryRun: false }).ok).toBe(true)
    await apply()
    expect(observation('App boots')?.project_key).toBe('github.com/me/renamed')
    expect(observation('Tool bug')?.project_key).toBe('github.com/me/renamed')
    expect(count('projects')).toBe(3)
  })

  test('what was forgotten after an import stays forgotten when it runs again', async () => {
    await apply()
    purge(db(), { kind: 'observation', id: observation('App boots')!.id as number }, { dryRun: false, now: () => NOW })
    purge(db(), { kind: 'project', key: 'tool' }, { dryRun: false, now: () => NOW })
    const before = counts()
    const again = await apply()
    expect(counts()).toEqual(before)
    expect(again.imported).toEqual({ sessions: 0, prompts: 0, observations: 0, summaries: 0 })
    expect(again.skipped).toContainEqual({ table: 'observations', reason: 'removed from Kinfold after an earlier import', count: 5 })
  })

  test('rows older than the store\'s retention are left out, not written and deleted again', async () => {
    writeDataSettings(db(), { retention: { observations: 1 } }, NOW)
    const report = await applyMapping(db(), mem, mapping(), { now: T + 250 + DAY_MS, redact })
    expect(observation('App boots')).toBeNull()
    expect(observation('Renamed note')).not.toBeNull()
    expect(report.skipped).toContainEqual({ table: 'observations', reason: 'older than Kinfold keeps memories', count: 2 })
  })
})

describe('claude-mem apply redacts on the way in', () => {
  const SECRET = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`

  test('no text column of any table holds the secret or a private span', async () => {
    mem.close()
    const path = join(temp.root, 'secrets.db')
    buildClaudeMemFixture(path)
    const source = new Database(path)
    insertRows(source, 'user_prompts', [{ content_session_id: 'c-app', prompt_number: 3, prompt_text: `use ${SECRET} <private>my diary</private>`, created_at_epoch: T + 700 }])
    insertRows(source, 'observations', [fixtureObservation({
      memory_session_id: 'm-app', project: 'app', type: 'discovery', title: `Token ${SECRET}`, subtitle: `sub ${SECRET}`, narrative: `narrative ${SECRET}`,
      facts: JSON.stringify([`fact ${SECRET}`]), files_read: JSON.stringify([`/tmp/${SECRET}`]), created_at_epoch: T + 710,
    })])
    insertRows(source, 'session_summaries', [{
      memory_session_id: 'm-app', project: 'app', request: `r ${SECRET}`, investigated: `i ${SECRET}`, learned: `l ${SECRET}`, completed: `c ${SECRET}`,
      next_steps: `n ${SECRET}`, notes: `o ${SECRET}`, prompt_number: 3, created_at_epoch: T + 720,
    }])
    source.close(false)
    mem = openClaudeMem(path)
    const report = await apply()
    const stored = JSON.stringify([
      db().query('SELECT * FROM prompts').all(), db().query('SELECT * FROM observations').all(), db().query('SELECT * FROM summaries').all(),
    ])
    expect(stored).not.toContain(SECRET)
    expect(stored).not.toContain('my diary')
    expect(stored).toContain('<redacted type=')
    expect(report.redacted).toBe(3)
    // Another marker key would write other refs: the second run still knows the rows.
    const again = await applyMapping(db(), mem, mapping(), { now: NOW, redact: { hmacKey: 'b'.repeat(64), epoch: 202701 } })
    expect(again.imported).toEqual({ sessions: 0, prompts: 0, observations: 0, summaries: 0 })
  })

  test('a private part over several lines never becomes the title, and the writer and project names are redacted too', async () => {
    const token = `ghp_${'a1B2'.repeat(9)}`
    const source = new Database(join(temp.root, 'claude-mem.db'))
    insertRows(source, 'observations', [
      fixtureObservation({ memory_session_id: 'm-app', project: 'app', type: 'change', title: '', narrative: '<private>my salary\nis high</private>\npublic part', created_at_epoch: T + 700 }),
      fixtureObservation({ memory_session_id: 'm-app', project: `p-${token}`, type: 'change', title: 'Named badly', narrative: 'x'.repeat(20_000), generated_by_model: token, created_at_epoch: T + 800 }),
    ])
    source.close(false)
    mem.close()
    mem = openClaudeMem(join(temp.root, 'claude-mem.db'))
    const report = await apply()
    expect(observation('public part')?.narrative).not.toContain('salary')
    expect(JSON.stringify(db().query('SELECT title, narrative FROM observations').all())).not.toContain('salary')
    expect(String(observation('Named badly')?.observer_model)).not.toContain(token)
    expect(JSON.stringify(db().query('SELECT display_name, aliases FROM projects').all())).not.toContain(token)
    expect(report.shortened).toBe(1)
  })
})

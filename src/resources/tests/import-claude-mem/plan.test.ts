import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import { type ClaudeMem, type CmProjectStats, openClaudeMem } from '../../import-claude-mem/read'
import { type Mapping, parseMapping, planMapping } from '../../import-claude-mem/plan'
import type { GitRunner } from '../../store/project-key'
import { buildClaudeMemFixture } from './fixture.test-support'

const ROOT_APP = 'a'.repeat(40)
const ROOT_TOOL = 'b'.repeat(40)
const NOW = Date.UTC(2026, 11, 10, 8, 0, 0)

interface FakeRepo { remote?: string; top: string; root: string }

function fakeGit(repos: Record<string, FakeRepo>, calls: string[] = []): GitRunner {
  return (cwd, args) => {
    calls.push(cwd)
    // The plan builds candidates with node:path, so on Windows they come back with backslashes.
    const repo = Object.entries(repos).find(([key]) => normalize(key) === normalize(cwd))?.[1]
    if (repo === undefined) return null
    if (args.includes('remote.origin.url')) return repo.remote ?? null
    if (args.includes('--show-toplevel')) return repo.top
    if (args.includes('rev-list')) return repo.root
    return null
  }
}

function fakeFs(dirs: Record<string, string[]>, listed: string[] = []) {
  const all = new Set<string>(Object.keys(dirs).map((dir) => normalize(dir)))
  for (const [dir, children] of Object.entries(dirs)) for (const child of children) all.add(normalize(join(dir, child)))
  return {
    exists: (path: string) => all.has(normalize(path)),
    listDir: (path: string) => {
      listed.push(path)
      return dirs[path] ?? []
    },
  }
}

let root: string
let mem: ClaudeMem
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kinfold-cm-plan-'))
  buildClaudeMemFixture(join(root, 'claude-mem.db'))
  mem = openClaudeMem(join(root, 'claude-mem.db'))
})
afterEach(() => {
  mem.close()
  rmSync(root, { recursive: true, force: true })
})

const REPOS: Record<string, FakeRepo> = {
  '/w/app': { remote: 'git@github.com:me/app.git', top: '/w/app', root: ROOT_APP },
  '/w/tool': { remote: 'https://github.com/me/tool', top: '/w/tool', root: ROOT_TOOL },
  '/w/deep/tool': { remote: 'https://github.com/me/wrong', top: '/w/deep/tool', root: 'c'.repeat(40) },
}

function plan(listed: string[] = [], gitCalls: string[] = []): Mapping {
  // /w/feature-x is gone; /w holds app, tool and a deeper folder that must not be read.
  const fs = fakeFs({ '/w': ['app', 'tool', 'deep'], '/w/deep': ['tool'] }, listed)
  return planMapping(mem, { git: fakeGit(REPOS, gitCalls), ...fs, now: NOW, source: '/imports/claude-mem.db' })
}

const entry = (mapping: Mapping, name: string) => mapping.projects.find((project) => project.name === name)!

describe('claude-mem plan', () => {
  test('the mapping lists every project by observations, with the database counts', () => {
    const mapping = plan()
    expect(mapping.source).toBe('/imports/claude-mem.db')
    expect(mapping.createdAt).toBe('2026-12-10T08:00:00.000Z')
    expect(mapping.counts).toEqual({ sessions: 6, observations: 11, summaries: 4, prompts: 6 })
    expect(mapping.projects.map((project) => project.name)).toEqual(['app', 'tool', 'app/feature-x', 'old-name'])
    expect(entry(mapping, 'app')).toMatchObject({ observations: 4, sessions: 3, summaries: 2, prompts: 4, folders: ['/w/app'], skip: false })
  })

  test('rule 1: a live folder resolves through project-key', () => {
    const app = entry(plan(), 'app')
    expect(app.into).toEqual({ key: 'github.com/me/app', kind: 'git-remote', displayName: 'app', rootCommit: ROOT_APP })
    expect(app.reason).toStartWith('rule 1:')
    expect(app.reason).toContain('/w/app')
  })

  test('rule 2: a name with a slash takes its base project\'s key', () => {
    const feature = entry(plan(), 'app/feature-x')
    expect(feature.into.key).toBe('github.com/me/app')
    expect(feature.into.kind).toBe('git-remote')
    expect(feature.reason).toStartWith('rule 2:')
    expect(feature.reason).toContain('app')
  })

  test('rule 3: a checkout named like the base, next to a known folder', () => {
    const listed: string[] = []
    const tool = entry(plan(listed), 'tool')
    expect(tool.into).toEqual({ key: 'github.com/me/tool', kind: 'git-remote', displayName: 'tool', rootCommit: ROOT_TOOL })
    expect(tool.reason).toStartWith('rule 3:')
    expect(tool.reason).toContain(join('/w', 'tool'))
    expect(listed).not.toContain('/w/deep')
    expect(listed.every((path) => path === '/w')).toBe(true)
  })

  test('rule 3: a workspace folder named like the base, whose checkouts sit one level down', () => {
    const stats: CmProjectStats[] = [
      { name: 'portal/dns', observations: 3, sessions: 1, summaries: 0, prompts: 0, folders: ['/o/portal/dns'] },
    ]
    const stub = { projects: () => stats, counts: () => ({ sessions: 1, observations: 3, summaries: 0, prompts: 0 }) } as unknown as ClaudeMem
    const fs = fakeFs({ '/o/portal': ['main'] })
    const git = fakeGit({ '/o/portal/main': { remote: 'git@github.com:org/portal.git', top: '/o/portal/main', root: ROOT_APP } })
    const mapping = planMapping(stub, { git, ...fs, now: NOW, source: 's' })
    expect(mapping.projects[0]!.into.key).toBe('github.com/org/portal')
    expect(mapping.projects[0]!.reason).toStartWith('rule 3:')
  })

  test('rule 4: nothing found keeps the name as a path key', () => {
    const old = entry(plan(), 'old-name')
    expect(old.into).toEqual({ key: 'old-name', kind: 'path', displayName: 'old-name', rootCommit: null })
    expect(old.reason).toBe('rule 4: no repo found')
  })

  test('rule 4: memory claude-mem filed under no name gets a key parseMapping accepts', () => {
    const stats: CmProjectStats[] = [{ name: '', observations: 2, sessions: 1, summaries: 0, prompts: 0, folders: [] }]
    const stub = { projects: () => stats, counts: () => ({ sessions: 1, observations: 2, summaries: 0, prompts: 0 }) } as unknown as ClaudeMem
    const mapping = planMapping(stub, { git: fakeGit({}), ...fakeFs({}), now: NOW, source: 's' })
    expect(mapping.projects[0]!.into).toEqual({ key: 'claude-mem-no-project', kind: 'path', displayName: 'claude-mem (no project)', rootCommit: null })
    expect(mapping.projects[0]!.reason).toBe('rule 4: no repo found; claude-mem gave no project name')
    expect(parseMapping(JSON.stringify(mapping), stub).ok).toBe(true)
  })

  test('stand-in projects are placed by name only', () => {
    const gitCalls: string[] = []
    const tool = entry(plan([], gitCalls), 'tool')
    // tool's sessions are one with no folder and a stand-in: no folder of its own is ever asked about.
    expect(tool.folders).toEqual([])
    expect(gitCalls.filter((cwd) => cwd === '')).toEqual([])
    expect(tool.reason).toStartWith('rule 3:')
  })

  describe('parseMapping', () => {
    const text = (edit: (mapping: Mapping) => void = () => {}): string => {
      const mapping = plan()
      edit(mapping)
      return JSON.stringify(mapping, null, 2)
    }

    test('accepts the plan as written, skip: true and an edited into', () => {
      expect(parseMapping(text(), mem).ok).toBe(true)
      const edited = parseMapping(text((mapping) => {
        entry(mapping, 'old-name').skip = true
        entry(mapping, 'tool').into = { key: 'github.com/me/other', kind: 'git-remote', displayName: 'other', rootCommit: null }
      }), mem)
      expect(edited.ok).toBe(true)
      if (edited.ok) {
        expect(entry(edited.value, 'old-name').skip).toBe(true)
        expect(entry(edited.value, 'tool').into.key).toBe('github.com/me/other')
      }
    })

    test('refuses invalid JSON with its line and column', () => {
      const broken = text().replace('"skip": false', '"skip": nope')
      const answer = parseMapping(broken, mem)
      expect(answer.ok).toBe(false)
      if (!answer.ok) expect(answer.error).toMatch(/line \d+, column \d+/)
    })

    test('refuses a kind outside the three', () => {
      const answer = parseMapping(text((mapping) => {
        (entry(mapping, 'tool').into as { kind: string }).kind = 'folder'
      }), mem)
      expect(answer).toEqual({ ok: false, error: 'projects[1] (tool): into.kind must be git-remote, git-root or path' })
    })

    test('refuses a name the database lacks, and a database name the file lacks', () => {
      const unknown = parseMapping(text((mapping) => {
        entry(mapping, 'old-name').name = 'nobody'
      }), mem)
      expect(unknown.ok).toBe(false)
      if (!unknown.ok) expect(unknown.error).toContain('nobody')
      const missing = parseMapping(text((mapping) => {
        mapping.projects = mapping.projects.filter((project) => project.name !== 'old-name')
      }), mem)
      expect(missing).toEqual({ ok: false, error: 'the mapping has no entry for old-name, which the database has' })
    })

    test('refuses counts that differ from the database', () => {
      const answer = parseMapping(text((mapping) => {
        mapping.counts.observations = 10
      }), mem)
      expect(answer).toEqual({ ok: false, error: 'the mapping was made from another copy: observations 10 in the mapping, 11 in the database; run --plan again' })
    })
  })
})

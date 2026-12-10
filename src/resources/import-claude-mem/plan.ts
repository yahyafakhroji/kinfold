// The plan step of `kinfold import claude-mem`: one mapping entry per
// claude-mem project name, saying which Kinfold project its memory goes
// to and why. The maintainer reviews and edits the file before apply.
// Guessing, first hit wins:
//   1. a recorded folder that still exists, keyed as Kinfold keys it;
//   2. for `base/rest`, the key project `base` got under rule 1;
//   3. a checkout named `base` in a parent of a known folder (or a checkout
//      inside a parent named `base`), one level down only;
//   4. the name itself as a path key (an empty name gets UNNAMED_KEY).

import { basename, dirname, join } from 'node:path'
import type { ClaudeMem, CmCounts } from './read'
import { type GitRunner, GitTimeoutError, type ProjectKey, type ProjectKeyKind, resolveProjectKey } from '../store/project-key'

export const KEY_KINDS: readonly ProjectKeyKind[] = ['git-remote', 'git-root', 'path']
/** Where rule 4 puts memory claude-mem filed under an empty project name. */
export const UNNAMED_KEY = 'claude-mem-no-project'

export interface MappingInto {
  key: string
  kind: ProjectKeyKind
  displayName: string
  rootCommit: string | null
}

export interface MappingEntry {
  name: string
  observations: number
  sessions: number
  summaries: number
  prompts: number
  folders: string[]
  into: MappingInto
  reason: string
  skip: boolean
}

export interface Mapping {
  source: string
  createdAt: string
  counts: CmCounts
  projects: MappingEntry[]
}

export interface PlanDeps {
  git: GitRunner
  exists: (path: string) => boolean
  listDir: (path: string) => string[]
  now: number
  source: string
}

const baseOf = (name: string): string => name.split('/')[0] ?? name

function resolveCheckout(folder: string, git: GitRunner): ProjectKey | null {
  try {
    const key = resolveProjectKey(folder, git, { withRoot: true })
    return key.kind === 'path' ? null : key
  } catch (error: unknown) {
    if (error instanceof GitTimeoutError) return null
    throw error
  }
}

const intoOf = (key: ProjectKey): MappingInto => ({ key: key.key, kind: key.kind, displayName: key.displayName, rootCommit: key.rootCommit ?? null })

export function planMapping(mem: ClaudeMem, deps: PlanDeps): Mapping {
  const stats = mem.projects()
  const placed = new Map<string, { into: MappingInto; reason: string }>()
  // Rule 1, for every project first: rule 2 and the parents rule 3 looks in depend on its hits.
  const ruleOne = new Map<string, { into: MappingInto; folder: string }>()
  const parents = new Set<string>()
  for (const project of stats) {
    for (const folder of project.folders) parents.add(dirname(folder))
    const live = project.folders.filter((folder) => deps.exists(folder))
    let hit: { into: MappingInto; folder: string } | null = null
    for (const folder of live) {
      const key = resolveCheckout(folder, deps.git)
      if (key !== null) {
        hit = { into: intoOf(key), folder }
        break
      }
    }
    if (hit === null && live.length > 0) {
      const folder = live[0]!
      hit = { into: { key: folder, kind: 'path', displayName: basename(folder) || folder, rootCommit: null }, folder }
    }
    if (hit === null) continue
    ruleOne.set(project.name, hit)
    placed.set(project.name, { into: hit.into, reason: `rule 1: folder ${hit.folder} still exists and resolves to ${hit.into.key}` })
    if (hit.into.kind !== 'path') {
      const top = deps.git(hit.folder, ['rev-parse', '--show-toplevel'])
      if (top !== null) parents.add(dirname(top))
    }
  }

  const liveParents = [...parents].filter((parent) => parent !== '' && deps.exists(parent)).sort()
  const listings = new Map<string, string[]>()
  const list = (dir: string): string[] => {
    let found = listings.get(dir)
    if (found === undefined) {
      found = deps.listDir(dir).slice().sort()
      listings.set(dir, found)
    }
    return found
  }
  const checkouts = new Map<string, { key: ProjectKey; folder: string } | null>()
  const findCheckout = (base: string): { key: ProjectKey; folder: string } | null => {
    if (checkouts.has(base)) return checkouts.get(base)!
    let found: { key: ProjectKey; folder: string } | null = null
    for (const parent of liveParents) {
      const candidates = [
        ...(list(parent).includes(base) ? [join(parent, base)] : []),
        ...(basename(parent) === base ? list(parent).map((child) => join(parent, child)) : []),
      ]
      for (const folder of candidates) {
        const key = resolveCheckout(folder, deps.git)
        if (key !== null) {
          found = { key, folder }
          break
        }
      }
      if (found !== null) break
    }
    checkouts.set(base, found)
    return found
  }

  const projects = stats.map((project): MappingEntry => {
    let decided = placed.get(project.name)
    const base = baseOf(project.name)
    if (decided === undefined && base !== project.name) {
      const from = ruleOne.get(base)
      if (from !== undefined) decided = { into: from.into, reason: `rule 2: same base name as ${base}, whose folder ${from.folder} resolves to ${from.into.key}` }
    }
    if (decided === undefined && base !== '') {
      const checkout = findCheckout(base)
      if (checkout !== null) decided = { into: intoOf(checkout.key), reason: `rule 3: checkout ${checkout.folder} is named like ${base} and resolves to ${checkout.key.key}` }
    }
    decided ??= project.name.trim() === ''
      ? { into: { key: UNNAMED_KEY, kind: 'path', displayName: 'claude-mem (no project)', rootCommit: null }, reason: 'rule 4: no repo found; claude-mem gave no project name' }
      : { into: { key: project.name, kind: 'path', displayName: project.name, rootCommit: null }, reason: 'rule 4: no repo found' }
    return { ...project, into: decided.into, reason: decided.reason, skip: false }
  })

  return { source: deps.source, createdAt: new Date(deps.now).toISOString(), counts: mem.counts(), projects }
}

/** The offset of the first syntax error in `text`, or null when it is valid JSON. */
export function jsonErrorOffset(text: string): number | null {
  let at = 0
  const fail = (): never => {
    throw at
  }
  const space = (): void => {
    while (at < text.length && ' \t\n\r'.includes(text[at]!)) at += 1
  }
  const literal = (word: string): void => {
    if (text.startsWith(word, at)) at += word.length
    else fail()
  }
  const string = (): void => {
    if (text[at] !== '"') fail()
    at += 1
    while (at < text.length) {
      const c = text[at]!
      if (c === '"') {
        at += 1
        return
      }
      if (c === '\\') {
        at += 1
        if (text[at] === 'u') {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(at + 1, at + 5))) fail()
          at += 5
        } else if ('"\\/bfnrt'.includes(text[at] ?? '')) at += 1
        else fail()
      } else if (c < ' ') fail()
      else at += 1
    }
    fail()
  }
  const number = (): void => {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(at))
    if (match === null) fail()
    at += match![0].length
  }
  const value = (): void => {
    space()
    const c = text[at]
    if (c === '{') {
      at += 1
      space()
      if (text[at] === '}') {
        at += 1
        return
      }
      for (;;) {
        space()
        string()
        space()
        if (text[at] !== ':') fail()
        at += 1
        value()
        space()
        if (text[at] === ',') at += 1
        else if (text[at] === '}') {
          at += 1
          return
        } else fail()
      }
    }
    if (c === '[') {
      at += 1
      space()
      if (text[at] === ']') {
        at += 1
        return
      }
      for (;;) {
        value()
        space()
        if (text[at] === ',') at += 1
        else if (text[at] === ']') {
          at += 1
          return
        } else fail()
      }
    }
    if (c === '"') return string()
    if (c === 't') return literal('true')
    if (c === 'f') return literal('false')
    if (c === 'n') return literal('null')
    number()
  }
  try {
    value()
    space()
    return at === text.length ? null : at
  } catch (offset: unknown) {
    if (typeof offset === 'number') return offset
    throw offset
  }
}

function lineAndColumn(text: string, offset: number): string {
  const before = text.slice(0, offset).split('\n')
  return `line ${before.length}, column ${before.at(-1)!.length + 1}`
}

type Check = { ok: true } | { ok: false; error: string }
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function checkEntry(entry: unknown, index: number): Check {
  if (!isRecord(entry) || typeof entry.name !== 'string') return { ok: false, error: `projects[${index}]: not an entry with a name` }
  const where = `projects[${index}] (${entry.name})`
  const into = entry.into
  if (!isRecord(into)) return { ok: false, error: `${where}: into must be an object` }
  if (typeof into.key !== 'string' || into.key.trim() === '') return { ok: false, error: `${where}: into.key must be a non-empty string` }
  if (!KEY_KINDS.includes(into.kind as ProjectKeyKind)) return { ok: false, error: `${where}: into.kind must be git-remote, git-root or path` }
  if (typeof into.displayName !== 'string' || into.displayName.trim() === '') return { ok: false, error: `${where}: into.displayName must be a non-empty string` }
  if (into.rootCommit !== undefined && into.rootCommit !== null && (typeof into.rootCommit !== 'string' || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(into.rootCommit))) {
    return { ok: false, error: `${where}: into.rootCommit must be a commit id or null` }
  }
  if (typeof entry.skip !== 'boolean') return { ok: false, error: `${where}: skip must be true or false` }
  return { ok: true }
}

/** Checks a mapping file against the database it is applied to; every refusal names the line or the field. */
export function parseMapping(text: string, mem: ClaudeMem): { ok: true; value: Mapping } | { ok: false; error: string } {
  const offset = jsonErrorOffset(text)
  if (offset !== null) return { ok: false, error: `the mapping is not valid JSON at ${lineAndColumn(text, offset)}` }
  const raw: unknown = JSON.parse(text)
  if (!isRecord(raw) || !Array.isArray(raw.projects) || !isRecord(raw.counts)) return { ok: false, error: 'the mapping needs counts and projects' }
  const actual = mem.counts()
  for (const table of ['sessions', 'observations', 'summaries', 'prompts'] as const) {
    const given = raw.counts[table]
    if (!isCount(given)) return { ok: false, error: `counts.${table} must be a whole number` }
    if (given !== actual[table]) {
      return { ok: false, error: `the mapping was made from another copy: ${table} ${given} in the mapping, ${actual[table]} in the database; run --plan again` }
    }
  }
  const known = new Map(mem.projects().map((project) => [project.name, project]))
  const seen = new Set<string>()
  const projects: MappingEntry[] = []
  for (const [index, entry] of raw.projects.entries()) {
    const check = checkEntry(entry, index)
    if (!check.ok) return check
    const value = entry as MappingEntry
    const stats = known.get(value.name)
    if (stats === undefined) return { ok: false, error: `projects[${index}] (${value.name}): the database has no project by that name` }
    if (seen.has(value.name)) return { ok: false, error: `projects[${index}] (${value.name}): listed twice` }
    seen.add(value.name)
    projects.push({
      ...stats,
      into: { key: value.into.key, kind: value.into.kind, displayName: value.into.displayName, rootCommit: value.into.rootCommit ?? null },
      reason: typeof value.reason === 'string' ? value.reason : '',
      skip: value.skip,
    })
  }
  for (const name of known.keys()) {
    if (!seen.has(name)) return { ok: false, error: `the mapping has no entry for ${name}, which the database has` }
  }
  return {
    ok: true,
    value: { source: typeof raw.source === 'string' ? raw.source : '', createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '', counts: actual, projects },
  }
}

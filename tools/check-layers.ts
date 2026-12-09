// The import rule for src/: a group may import from itself and from groups
// below it, never from a group above. Static and dynamic imports, re-exports
// and new URL('<file>', import.meta.url) paths all count, type-only imports
// included. tools/affected-tests.ts selects tests by group, so in tests and
// test helpers two more kinds count: a string naming a path under src/
// ('src/ui/...', or the segments 'src', 'ui'), and a path built from the
// test's own folder (join or resolve of import.meta.dir and plain strings)
// that lands in a higher group or on src/ itself, which is how a test scans
// the whole tree. Every test under src/ sits in its group's tests/ folder.
// A test that checks all of src/ lives in tools/source-rules/, which runs on
// every pull request. CI runs this in the types job.

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path/posix'

export const GROUPS = ['system', 'resources', 'plugins', 'controllers', 'ui'] as const

export interface Dependency {
  from: string
  to: string
  line: number
  kind: 'import' | 'dynamic-import' | 'url' | 'path'
}

const ROOT = join(import.meta.dir.replaceAll('\\', '/'), '..')

const PATTERNS: ReadonlyArray<[RegExp, Dependency['kind']]> = [
  [/\b(?:from|import)\s*['"]([^'"\n]+)['"]/g, 'import'],
  [/\bimport\(\s*['"]([^'"\n]+)['"]\s*\)/g, 'dynamic-import'],
  [/\bnew URL\(\s*['"]([^'"\n]+)['"]\s*,\s*import\.meta\.url\s*\)/g, 'url'],
]

const resolve = (from: string, specifier: string): string => {
  const base = normalize(join(dirname(from), specifier))
  if (/\.(tsx?|json|txt|sh|wasm|html|css|svg|png)$/.test(base)) return base
  for (const candidate of [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (existsSync(join(ROOT, candidate))) return candidate
  }
  return `${base}.ts`
}

const SRC_PATH = /(['"`])(src\/[^'"`\n]*)\1/g
const SRC_SEGMENTS = new RegExp(`(['"])src\\1\\s*,\\s*(['"])(${GROUPS.join('|')})\\2`, 'g')
const FROM_OWN_FOLDER = /\b(?:join|resolve)\(\s*import\.meta\.dir\s*,([^()]*)\)/g

/** The plain string arguments of a call, or null when one is not a plain string. */
const literals = (args: string): string[] | null => {
  const parts = args.split(',').map((part) => part.trim()).filter((part) => part !== '')
  return parts.every((part) => /^(['"])[^'"]*\1$/.test(part)) ? parts.map((part) => part.slice(1, -1)) : null
}

const isTestCode = (path: string): boolean => path.includes('/tests/') || path.endsWith('test-support.ts')

export function dependenciesOf(file: string, text: string): Dependency[] {
  const from = file.replaceAll('\\', '/')
  const found: Array<Dependency & { at: number }> = []
  const lineAt = (at: number): number => text.slice(0, at).split('\n').length
  for (const [pattern, kind] of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const specifier = match[1]!
      if (!specifier.startsWith('.')) continue
      const at = match.index! + match[0].indexOf(specifier)
      found.push({ from, to: resolve(from, specifier), line: lineAt(at), kind, at })
    }
  }
  if (isTestCode(from)) {
    for (const match of text.matchAll(SRC_PATH)) {
      const path = match[2]!
      if (path.includes('${')) continue
      found.push({ from, to: path, line: lineAt(match.index! + 1), kind: 'path', at: match.index! + 1 })
    }
    for (const match of text.matchAll(SRC_SEGMENTS)) {
      found.push({ from, to: `src/${match[3]!}/`, line: lineAt(match.index! + 1), kind: 'path', at: match.index! + 1 })
    }
    for (const match of text.matchAll(FROM_OWN_FOLDER)) {
      const parts = literals(match[1]!)
      if (parts === null) continue
      const to = normalize(join(dirname(from), ...parts))
      if (to === 'src' || to.startsWith('src/')) found.push({ from, to, line: lineAt(match.index!), kind: 'path', at: match.index! })
    }
  }
  return found.sort((a, b) => a.at - b.at).map(({ at: _at, ...dep }) => dep)
}

// src/ itself ranks above every group: a test that reaches it can read any of them.
const rank = (path: string): number => {
  if (path === 'src' || path === 'src/') return GROUPS.length
  const match = /^src\/([^/]+)(?:\/|$)/.exec(path)
  return match === null ? -1 : GROUPS.indexOf(match[1] as (typeof GROUPS)[number])
}

const group = (path: string): string => GROUPS[rank(path)] ?? (rank(path) === GROUPS.length ? 'all of src' : '?')

export function upward(deps: readonly Dependency[]): Dependency[] {
  return deps.filter((dep) => {
    const from = rank(dep.from)
    return from >= 0 && rank(dep.to) > from
  })
}

/** The upward dependencies in the given files' text, each a failure of the check. */
export function check(files: ReadonlyArray<{ path: string; text: string }>): Dependency[] {
  return upward(files.flatMap(({ path, text }) => dependenciesOf(path, text)))
}

// Every name bun test picks up, and the DOM tests dom-tests.test.ts runs.
const TEST_FILE = /[._](test|spec)\.[cm]?[jt]sx?$|\.dom\.tsx$/

/** The src/ test files that sit outside their group's tests/ folder, which the test selection would never run. */
export function misplacedTests(paths: readonly string[]): string[] {
  const inTests = new RegExp(`^src/(${GROUPS.join('|')})/tests/`)
  return paths.filter((path) => path.startsWith('src/') && TEST_FILE.test(path) && !inTests.test(path))
}

export function trackedFiles(root = ROOT): Set<string> {
  const listed = Bun.spawnSync(['git', 'ls-files', 'src'], { cwd: root })
  if (listed.exitCode !== 0) throw new Error(`git ls-files src failed: ${listed.stderr.toString().trim()}`)
  return new Set(listed.stdout.toString().trim().split('\n').filter((file) => file !== ''))
}

export function repoFiles(root = ROOT): Array<{ path: string; text: string }> {
  const files = [...trackedFiles(root)].filter((file) => /\.tsx?$/.test(file))
  return files.map((path) => ({ path, text: readFileSync(join(root, path), 'utf8') }))
}

if (import.meta.main) {
  const tracked = trackedFiles()
  const found = check(repoFiles())
  for (const dep of found) console.log(`${dep.from}:${dep.line} ${dep.kind === 'path' ? 'names' : 'imports'} ${dep.to} (${group(dep.from)} -> ${group(dep.to)})`)
  const misplaced = misplacedTests([...tracked])
  for (const path of misplaced) console.log(`${path} is a test outside its group's tests/ folder`)
  process.exit(found.length === 0 && misplaced.length === 0 ? 0 : 1)
}

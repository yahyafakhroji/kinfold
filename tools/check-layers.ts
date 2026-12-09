// The import rule for src/: a group may import from itself and from groups
// below it, never from a group above. Static and dynamic imports, re-exports
// and new URL('<file>', import.meta.url) paths all count, type-only imports
// included. In tests and test helpers a string that names a tracked file
// under src/ counts too, since tools/affected-tests.ts selects tests by group.
// Every test under src/ sits in its group's tests/ folder. CI runs this in
// the types job.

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

const isTestCode = (path: string): boolean => path.includes('/tests/') || path.endsWith('test-support.ts')

export function dependenciesOf(file: string, text: string, tracked: ReadonlySet<string> = new Set()): Dependency[] {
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
      if (path.includes('${') || !tracked.has(path)) continue
      const at = match.index! + 1
      found.push({ from, to: path, line: lineAt(at), kind: 'path', at })
    }
  }
  return found.sort((a, b) => a.at - b.at).map(({ at: _at, ...dep }) => dep)
}

const rank = (path: string): number => {
  const match = /^src\/([^/]+)\//.exec(path)
  return match === null ? -1 : GROUPS.indexOf(match[1] as (typeof GROUPS)[number])
}

const group = (path: string): string => GROUPS[rank(path)] ?? '?'

export function upward(deps: readonly Dependency[]): Dependency[] {
  return deps.filter((dep) => {
    const from = rank(dep.from)
    return from >= 0 && rank(dep.to) > from
  })
}

/** The upward dependencies in the given files' text, each a failure of the check. */
export function check(files: ReadonlyArray<{ path: string; text: string }>, tracked: ReadonlySet<string> = new Set()): Dependency[] {
  return upward(files.flatMap(({ path, text }) => dependenciesOf(path, text, tracked)))
}

/** The src/ test files that sit outside their group's tests/ folder, which the test selection would never run. */
export function misplacedTests(paths: readonly string[]): string[] {
  const inTests = new RegExp(`^src/(${GROUPS.join('|')})/tests/`)
  return paths.filter((path) => path.startsWith('src/') && /\.(test\.tsx?|dom\.tsx)$/.test(path) && !inTests.test(path))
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
  const found = check(repoFiles(), tracked)
  for (const dep of found) console.log(`${dep.from}:${dep.line} ${dep.kind === 'path' ? 'names' : 'imports'} ${dep.to} (${group(dep.from)} -> ${group(dep.to)})`)
  const misplaced = misplacedTests([...tracked])
  for (const path of misplaced) console.log(`${path} is a test outside its group's tests/ folder`)
  process.exit(found.length === 0 && misplaced.length === 0 ? 0 : 1)
}

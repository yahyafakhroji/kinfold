// The import rule for src/: a group may import from itself and from groups
// below it, never from a group above. Static and dynamic imports, re-exports
// and new URL('<file>', import.meta.url) paths all count, type-only imports
// included. CI runs this in the types job.

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path/posix'

export const GROUPS = ['system', 'resources', 'plugins', 'controllers', 'ui'] as const

export interface Dependency {
  from: string
  to: string
  line: number
  kind: 'import' | 'dynamic-import' | 'url'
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

export function dependenciesOf(file: string, text: string): Dependency[] {
  const from = file.replaceAll('\\', '/')
  const found: Array<Dependency & { at: number }> = []
  for (const [pattern, kind] of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const specifier = match[1]!
      if (!specifier.startsWith('.')) continue
      const at = match.index! + match[0].indexOf(specifier)
      const line = text.slice(0, at).split('\n').length
      found.push({ from, to: resolve(from, specifier), line, kind, at })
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
export function check(files: ReadonlyArray<{ path: string; text: string }>): Dependency[] {
  return upward(files.flatMap(({ path, text }) => dependenciesOf(path, text)))
}

export function repoFiles(root = ROOT): Array<{ path: string; text: string }> {
  const files = Bun.spawnSync(['git', 'ls-files', 'src'], { cwd: root }).stdout.toString().trim().split('\n').filter((file) => /\.tsx?$/.test(file))
  return files.map((path) => ({ path, text: readFileSync(join(root, path), 'utf8') }))
}

if (import.meta.main) {
  const found = check(repoFiles())
  for (const dep of found) console.log(`${dep.from}:${dep.line} imports ${dep.to} (${group(dep.from)} -> ${group(dep.to)})`)
  process.exit(found.length === 0 ? 0 : 1)
}

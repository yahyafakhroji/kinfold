// The test folders a pull request's changes can affect. A change under
// src/<group>/ runs that group's tests/ folder and the tests/ folder of every
// group above it, which the import rule in tools/check-layers.ts makes safe.
// The folders outside src/ always run. Any other change, a file directly
// under src/ included, runs the whole suite, and so does a change to any
// file test/preload.ts loads, since that code runs before every test. CI's test jobs run this on a
// pull request; a push to main always runs everything.
//
//   bun tools/affected-tests.ts <base>
//
// prints `all`, or one folder per line for `bun test`, and the reason on stderr.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { GROUPS, dependenciesOf } from './check-layers'

const ROOT = join(import.meta.dir, '..')

export const ALWAYS_RUN = ['./tools', './test', './scripts', './npm'] as const

/** Paths no test can depend on, so a pull request that only changes these runs the always-run folders. */
export const IGNORED: readonly RegExp[] = [
  /^\.changeset\//,
  /^README\.md$/,
  /^CHANGELOG\.md$/,
  /^LICENSE$/,
  /^NOTICE$/,
  /^assets\//,
  /^docs\//,
  /^\.gitignore$/,
  /^\.gitattributes$/,
]

export type Selection = { kind: 'all'; reason: string } | { kind: 'some'; folders: string[]; reason: string }

const GROUP_PATH = new RegExp(`^src/(${GROUPS.join('|')})/`)

/** Every file under src/ that test/preload.ts loads, directly or through other files. */
export function preloadFiles(root = ROOT): Set<string> {
  const seen = new Set<string>()
  const queue = ['test/preload.ts']
  while (queue.length > 0) {
    const file = queue.pop()!
    if (!existsSync(join(root, file))) continue
    for (const dep of dependenciesOf(file, readFileSync(join(root, file), 'utf8'))) {
      if (!dep.to.startsWith('src/') || seen.has(dep.to)) continue
      seen.add(dep.to)
      queue.push(dep.to)
    }
  }
  return seen
}

export function select(changed: readonly string[], preload: ReadonlySet<string> = new Set()): Selection {
  const counted = changed.filter((path) => !IGNORED.some((pattern) => pattern.test(path)))
  const loaded = counted.find((path) => preload.has(path))
  if (loaded !== undefined) return { kind: 'all', reason: `${loaded} is loaded by test/preload.ts` }
  const outside = counted.find((path) => !GROUP_PATH.test(path))
  if (outside !== undefined) return { kind: 'all', reason: `${outside} is outside the src/ groups` }
  const ranks = counted.map((path) => GROUPS.indexOf(GROUP_PATH.exec(path)![1] as (typeof GROUPS)[number]))
  if (ranks.length === 0) return { kind: 'some', folders: [...ALWAYS_RUN], reason: 'no change under src/ groups' }
  const lowest = Math.min(...ranks)
  const groups = GROUPS.slice(lowest)
  return {
    kind: 'some',
    folders: [...groups.map((group) => `./src/${group}/tests`), ...ALWAYS_RUN],
    reason: `lowest changed group is ${GROUPS[lowest]} (${counted.find((_, index) => ranks[index] === lowest)})`,
  }
}

/** Every path changed since the merge base with `base`, both sides of a rename included. */
export function changedFiles(base: string, root = process.cwd()): string[] {
  const diff = Bun.spawnSync(['git', '-c', 'core.quotepath=off', 'diff', '--name-only', '--no-renames', '-z', `${base}...HEAD`], { cwd: root })
  if (diff.exitCode !== 0) throw new Error(`git diff ${base}...HEAD failed: ${diff.stderr.toString().trim()}`)
  return diff.stdout.toString().split('\0').filter((path) => path !== '')
}

if (import.meta.main) {
  const base = process.argv[2]
  if (base === undefined || base === '') {
    console.error('usage: bun tools/affected-tests.ts <base>')
    process.exit(2)
  }
  const selection = select(changedFiles(base), preloadFiles())
  console.error(`affected tests: ${selection.reason}`)
  console.log(selection.kind === 'all' ? 'all' : selection.folders.join('\n'))
}

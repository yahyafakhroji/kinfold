// The test folders a pull request's changes can affect. A change under
// src/<group>/ runs that group's tests/ folder and the tests/ folder of every
// group above it, which the import rule in tools/check-layers.ts makes safe.
// The folders outside src/ always run. Any other change, a file directly
// under src/ included, runs the whole suite. CI's test jobs run this on a
// pull request; a push to main always runs everything.
//
//   bun tools/affected-tests.ts <base>
//
// prints `all`, or one folder per line for `bun test`, and the reason on stderr.

import { GROUPS } from './check-layers'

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

export function select(changed: readonly string[]): Selection {
  const counted = changed.filter((path) => !IGNORED.some((pattern) => pattern.test(path)))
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
  const selection = select(changedFiles(base))
  console.error(`affected tests: ${selection.reason}`)
  console.log(selection.kind === 'all' ? 'all' : selection.folders.join('\n'))
}

// Every action a workflow runs is pinned to a commit, and a job that never
// pushes does not leave the token in .git/config. Reads the YAML as text, like
// the other workflow tests.

import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const GITHUB = join(import.meta.dir, '..', '.github')

/** Every workflow and composite action file, by its path under .github. */
function files(): { name: string; text: string }[] {
  const workflows = readdirSync(join(GITHUB, 'workflows')).filter((name) => name.endsWith('.yml')).map((name) => join('workflows', name))
  const actions = readdirSync(join(GITHUB, 'actions')).map((name) => join('actions', name, 'action.yml'))
  return [...workflows, ...actions].map((name) => ({ name, text: readFileSync(join(GITHUB, name), 'utf8') }))
}

/** The workflows whose jobs push with git, so their checkout keeps the token. */
const PUSHING = new Set([join('workflows', 'version.yml')])

/**
 * The actions this repository's settings allow besides GitHub's own: Settings >
 * Actions > General > "Allow or block specified actions". GitHub refuses to
 * start a workflow that names any other, and says so only when it runs, which
 * for release.yml is after the tag is pushed. CI cannot read that setting, so
 * change the setting first, then this list.
 */
const ALLOWED = ['oven-sh/setup-bun@*', 'sigstore/cosign-installer@6f9f17788090df1f26f669e9d70d6ae9567deba6']
const isAllowed = (target: string): boolean =>
  /^(?:actions|github)\//.test(target) || ALLOWED.some((pattern) => (pattern.endsWith('@*') ? target.startsWith(pattern.slice(0, -1)) : target === pattern))

describe('workflow pins', () => {
  test("every action is one the repository's settings allow", () => {
    const remote = files().flatMap((file) => [...file.text.matchAll(/^\s*(?:- )?uses: (\S+)/gm)].map((match) => match[1]!)).filter((target) => !target.startsWith('./'))
    expect(remote.filter((target) => !isAllowed(target))).toEqual([])
    // An action allowed at one commit is refused at the next, so an update to it needs the setting changed too.
    expect(isAllowed(`sigstore/cosign-installer@${'0'.repeat(40)}`)).toBe(false)
    expect(isAllowed(`someone/else@${'0'.repeat(40)}`)).toBe(false)
  })

  test('every action is pinned to a full commit SHA with its version in a comment', () => {
    const uses = files().flatMap((file) => [...file.text.matchAll(/^\s*(?:- )?uses: (\S+)(.*)$/gm)].map((match) => ({ file: file.name, target: match[1]!, rest: match[2]! })))
    const remote = uses.filter((use) => !use.target.startsWith('./'))
    expect(remote.length).toBeGreaterThan(10)
    for (const use of remote) expect(`${use.file}: ${use.target}${use.rest}`).toMatch(/: [\w.-]+(?:\/[\w.-]+)+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/)
  })

  test('a checkout keeps its credentials only in a workflow that pushes', () => {
    for (const file of files()) {
      const checkouts = [...file.text.matchAll(/^(\s*)- uses: actions\/checkout@.*\n((?:\1 {2}.*\n)*)/gm)].map((match) => match[2]!)
      for (const block of checkouts) expect(`${file.name}: ${block.includes('persist-credentials: false')}`).toBe(`${file.name}: ${!PUSHING.has(file.name)}`)
    }
    // version.yml is the one that pushes: a tag in one job, a branch in the other.
    const version = readFileSync(join(GITHUB, 'workflows', 'version.yml'), 'utf8')
    expect(version).toContain('git push origin "refs/tags/v$VERSION"')
    expect(version).toContain('git push --force origin "$head"')
  })
})

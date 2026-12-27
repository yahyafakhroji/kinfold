// Pins the shape of the tag-triggered release workflow. Like the smoke workflow
// test, it reads the YAML as text so no YAML parser joins the dev dependencies.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { WAIT_LIMIT_MS } from './npm-ready'
import { NPM_TARGETS } from './pack-npm'

const WORKFLOWS = join(import.meta.dir, '..', '.github', 'workflows')
const release = (): string => readFileSync(join(WORKFLOWS, 'release.yml'), 'utf8')

/** The text of one top-level job, from its key to the next job key. */
function job(text: string, name: string): string {
  const jobs = text.slice(text.indexOf('\njobs:'))
  const start = jobs.search(new RegExp(`^  ${name}:\\s*$`, 'm'))
  expect(start).toBeGreaterThan(-1)
  const rest = jobs.slice(start + 1)
  const next = rest.search(/^ {2}[a-z][\w-]*:\s*$/m)
  return next === -1 ? rest : rest.slice(0, next)
}

describe('release workflow', () => {
  test('release.yml runs on v tags, pushed or dispatched by the version workflow', () => {
    const text = release()
    expect(text).toMatch(/^on:\n {2}push:\n {4}tags:\n {6}- 'v\*'\n {2}workflow_dispatch:\n/m)
    expect(text).not.toContain('pull_request')
    // A dispatch on a branch named like a version must not release that branch.
    expect(job(text, 'check')).toContain('REF_TYPE: ${{ github.ref_type }}')
    expect(job(text, 'check')).toContain('if [ "$REF_TYPE" != "tag" ]')
  })

  test('only ci runs on pull requests; release-build, wsl and driver-check run by hand', () => {
    for (const name of ['release-build.yml', 'wsl.yml', 'driver-check.yml']) {
      const text = readFileSync(join(WORKFLOWS, name), 'utf8')
      expect(text).not.toContain('pull_request')
      expect(text).toContain('\n  workflow_dispatch:')
    }
    const build = readFileSync(join(WORKFLOWS, 'release-build.yml'), 'utf8')
    expect(build).not.toContain('DRAFT_PR_VERSION')
    expect(build).toMatch(/workflow_dispatch:\n {4}inputs:\n {6}version:\n(?: {8}.*\n)*? {8}required: true/)
  })

  test('release.yml defaults to no permissions, and only the npm and MCP Registry jobs have id-token: write', () => {
    const text = release()
    expect(text).toMatch(/^permissions: \{\}\s*$/m)
    expect([...text.matchAll(/id-token: write/g)]).toHaveLength(2)
    for (const name of ['npm-publish', 'mcp-registry']) expect(job(text, name)).toContain('id-token: write')
    // Only the jobs that create, promote or discard the Release may write to the repo.
    for (const name of ['github-release', 'promote', 'discard']) expect(job(text, name)).toContain('contents: write')
    expect([...text.matchAll(/contents: write/g)]).toHaveLength(3)
  })

  test('release.yml smoke-tests the real prerelease before it is promoted and published', () => {
    const text = release()
    // A final build checks itself against its own GitHub Release, so the Release must exist before the smoke.
    expect(job(text, 'build')).toContain('skip_smoke: true')
    expect(job(text, 'github-release')).toContain('--prerelease')
    const smoke = job(text, 'smoke')
    expect(smoke).toContain('uses: ./.github/workflows/smoke.yml')
    expect(smoke).toContain('needs: [check, github-release]')
    const promote = job(text, 'promote')
    expect(promote).toContain('needs: [check, smoke]')
    expect(promote).toContain('gh release edit "v$VERSION" --prerelease=false --latest')
    expect(job(text, 'npm-publish')).toContain('needs: [check, build, promote]')
    const discard = job(text, 'discard')
    // A cancelled smoke must not leave an untested prerelease behind either.
    expect(discard).toContain("if: (failure() || cancelled()) && needs.github-release.result == 'success'")
    expect(discard).toContain('gh release delete "v$VERSION" --yes')
    expect(discard).not.toContain('--cleanup-tag')
  })

  test('release-build.yml smoke-tests unless its caller runs the smoke itself', () => {
    const called = readFileSync(join(WORKFLOWS, 'release-build.yml'), 'utf8')
    expect(called).toMatch(/^ {6}skip_smoke:\n/m)
    const smokeJob = called.slice(called.indexOf('\n  smoke:'))
    expect(smokeJob).toContain('if: ${{ !inputs.skip_smoke }}')
  })

  test('release.yml checks the tag is a release version on main, or a prerelease on beta', () => {
    const check = job(release(), 'check')
    expect(check).toContain('fetch-depth: 0')
    expect(check).toContain('git merge-base --is-ancestor "$GITHUB_SHA" origin/main')
    expect(check).toContain('git merge-base --is-ancestor "$GITHUB_SHA" origin/beta')
    expect(check).toContain('PRERELEASE: ${{ steps.version.outputs.prerelease }}')
    expect(check).toContain('0.0.0-dev')
  })

  test("release.yml calls release-build.yml with the tag's version", () => {
    const text = release()
    const build = job(text, 'build')
    expect(build).toContain('uses: ./.github/workflows/release-build.yml')
    expect(build).toContain('version: ${{ needs.check.outputs.version }}')
    const called = readFileSync(join(WORKFLOWS, 'release-build.yml'), 'utf8')
    expect(called).toMatch(/^ {2}workflow_call:\n {4}inputs:\n {6}version:\n/m)
  })

  test('release.yml makes the GitHub Release before it publishes to npm', () => {
    const text = release()
    const github = job(text, 'github-release')
    expect(github).toContain('sha256sum --check SHA256SUMS')
    expect(github).toContain('scripts/install.sh')
    expect(github).toContain('scripts/install.ps1')
    expect(github).toContain('gh release create "v$VERSION"')
    expect(github).toContain('--verify-tag')
    expect(github).toContain('bun tools/release-notes.ts dist "$VERSION"')
    expect(github).toContain('--notes-file "$RUNNER_TEMP/RELEASE_NOTES.md"')
    // The notes are moved out before dist/* is uploaded, so they never become an asset.
    expect(github.indexOf('mv dist/RELEASE_NOTES.md')).toBeLessThan(github.indexOf('gh release create'))
    expect(job(text, 'npm-publish')).toContain('needs: [check, build, promote]')
  })

  test('release.yml uploads the license files with the programs', () => {
    const github = job(release(), 'github-release')
    const copy = github.indexOf('cp LICENSE NOTICE THIRD_PARTY_NOTICES.md dist/')
    expect(copy).toBeGreaterThan(-1)
    expect(copy).toBeLessThan(github.indexOf('gh release create'))
  })

  test('release.yml publishes the five cli packages before the launcher', () => {
    const npm = job(release(), 'npm-publish')
    expect(npm).toContain('sha256sum --check SHA256SUMS')
    expect(npm).toContain('bun tools/pack-npm.ts dist "$VERSION"')
    const order = [...npm.matchAll(/dist\/npm\/([\w-]+)/g)].map((match) => match[1])
    expect(order).toEqual([...NPM_TARGETS.map((target) => target.dir), 'kinfold'])
    expect([...npm.matchAll(/npm publish --provenance --access public/g)].length).toBeGreaterThan(0)
  })

  test('release.yml publishes the launcher only once npm serves every program', () => {
    // npm takes minutes to serve an upload. In 0.8.0 the launcher was there first, and an install had no program for its platform.
    const npm = job(release(), 'npm-publish')
    const wait = npm.indexOf('bun tools/npm-ready.ts "$VERSION"')
    expect(wait).toBeGreaterThan(npm.indexOf('publish dist/npm/cli-windows-x64'))
    expect(wait).toBeLessThan(npm.indexOf('publish dist/npm/kinfold'))
    // The step's shell stops at the first failure, and the job outlasts the wait.
    expect(Number(/timeout-minutes: (\d+)/.exec(npm)![1])).toBeGreaterThan(WAIT_LIMIT_MS / 60_000 + 10)
  })

  test('release.yml publishes to npm only the programs the GitHub Release lists', () => {
    // The smoke runs third-party installers between the two jobs, so the list inside the artifact cannot vouch for it.
    const npm = job(release(), 'npm-publish')
    const fetched = npm.indexOf('gh release download "v$VERSION" --pattern SHA256SUMS --dir "$RUNNER_TEMP/release" --repo "$GITHUB_REPOSITORY"')
    const compared = npm.indexOf('cmp dist/SHA256SUMS "$RUNNER_TEMP/release/SHA256SUMS"')
    expect(fetched).toBeGreaterThan(-1)
    expect(compared).toBeGreaterThan(fetched)
    expect(npm.indexOf('sha256sum --check SHA256SUMS')).toBeGreaterThan(compared)
    expect(npm.indexOf('bun tools/pack-npm.ts')).toBeGreaterThan(compared)
  })

  test('release.yml pins the exact npm that runs with the OIDC token', () => {
    const npm = job(release(), 'npm-publish')
    expect(npm).toMatch(/npm install -g npm@\d+\.\d+\.\d+\s/)
    expect(npm).not.toContain('npm@latest')
  })

  test('release.yml lists the release in the MCP Registry after npm has it', () => {
    const registry = job(release(), 'mcp-registry')
    expect(registry).toContain('needs: [check, npm-publish]')
    // The registry's versions cannot be changed or taken back, so only a final release goes there.
    expect(registry).toContain("if: needs.check.outputs.prerelease != 'true'")
    expect(registry).toContain('contents: read')
    expect(registry).toContain('MCP_PUBLISHER_VERSION: v1.8.43')
    // The publisher runs with the job's identity: it is verified before it is unpacked, and unpacked before it signs in.
    const steps = ['npm view "kinfold@$VERSION" mcpName', 'cosign verify-blob', 'tar xzf', './mcp-publisher login github-oidc', './mcp-publisher publish'].map((text) => registry.indexOf(text))
    expect(steps.every((at) => at > -1)).toBe(true)
    expect([...steps].sort((a, b) => a - b)).toEqual(steps)
    // A rerun of a release that is already listed publishes nothing.
    expect([...registry.matchAll(/if: steps\.listed\.outputs\.listed != 'true'/g)].length).toBeGreaterThanOrEqual(4)
    for (const text of ['secrets.', 'releases/latest', 'bun ']) expect(registry).not.toContain(text)
  })

  test('release.yml never names an npm token', () => {
    const text = release()
    expect(text).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN|_authToken|\.npmrc/)
  })

  test('release.yml signs the checksum list before it uploads it, and only that step sees the signing key', () => {
    const text = release()
    expect([...text.matchAll(/secrets\.\w+/g)].map((match) => match[0])).toEqual(['secrets.KINFOLD_RELEASE_SIGNING_KEY'])
    const github = job(text, 'github-release')
    const step = github.split(/^ {6}- /m).find((part) => part.includes('secrets.'))!
    expect(step).toContain('KINFOLD_RELEASE_SIGNING_KEY: ${{ secrets.KINFOLD_RELEASE_SIGNING_KEY }}')
    expect(step).toContain('run: bun tools/release-key.ts sign dist/SHA256SUMS "$VERSION"')
    const signed = github.indexOf('tools/release-key.ts sign')
    expect(signed).toBeGreaterThan(github.indexOf('sha256sum --check SHA256SUMS'))
    expect(signed).toBeLessThan(github.indexOf('gh release create'))
  })
})

describe('version workflow', () => {
  const version = (): string => readFileSync(join(WORKFLOWS, 'version.yml'), 'utf8')

  test('version.yml runs on pushes to main and beta, one run at a time', () => {
    const text = version()
    expect(text).toMatch(/^on:\n {2}push:\n {4}branches:\n {6}- main\n {6}- beta\n/m)
    expect(text).toMatch(/^permissions: \{\}\s*$/m)
    expect(text).toContain('cancel-in-progress: false')
    expect(text).not.toContain('secrets.')
    expect(text).not.toContain('id-token')
  })

  test('version.yml tags an untagged version and dispatches release.yml on the tag', () => {
    const tag = job(version(), 'tag')
    expect(tag).toContain('actions: write')
    expect(tag).toContain('contents: write')
    expect(tag).toContain('bun tools/changesets.ts plan')
    expect(tag).toContain('git push origin "refs/tags/v$VERSION"')
    expect(tag).toContain('gh workflow run release.yml --ref "v$VERSION"')
    // The tag goes on the commit that set the version, even when a later push's run gets there first.
    expect(tag).toContain("git log -1 --format=%H -G'\"version\":' -- package.json")
    expect(tag).toContain('git tag "v$VERSION" "$commit"')
    // A tag whose release never started (the dispatch failed) is dispatched again on the next run.
    expect(tag).toContain('gh run list --workflow release.yml --branch "v$VERSION"')
    expect(tag).toContain('=~ ^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$')
    // beta only makes prereleases; finals come from main.
    expect(tag).toContain('if [ "$BRANCH" = "beta" ] && [[ "$VERSION" != *-* ]]')
    expect(tag.indexOf('git push origin')).toBeLessThan(tag.indexOf('gh workflow run'))
  })

  test('version.yml opens or updates one Version PR from changeset version', () => {
    const pr = job(version(), 'version-pr')
    expect(pr).toContain('pull-requests: write')
    expect(pr).toContain("if: needs.tag.outputs.pending != '0'")
    expect(pr).toContain('bunx changeset version')
    // A rerun of an old run must not rebuild the Version PR from a stale commit.
    expect(pr).toContain('git ls-remote origin "refs/heads/$BRANCH"')
    expect(pr).toContain('changeset-release/$BRANCH')
    expect(pr).toContain('--title "Version $NEXT"')
    // A short body: one line per changeset, and a link to the full notes.
    expect(pr).toContain('bun tools/changesets.ts digest "$NEXT"')
    expect(pr).toContain('blob/$head/CHANGELOG.md')
    expect(pr).toContain("git commit -m \"chore: version $NEXT\"")
    expect(pr).not.toMatch(/Co-Authored-By|Claude/i)
  })

  test('version.yml stamps the plugin skill between changeset version and the commit', () => {
    const pr = job(version(), 'version-pr')
    const bump = pr.indexOf('bunx changeset version')
    const stamp = pr.indexOf('bun tools/plugin-listing.ts stamp')
    const add = pr.indexOf('git add -A')
    expect(bump).toBeGreaterThan(-1)
    expect(stamp).toBeGreaterThan(bump)
    expect(add).toBeGreaterThan(stamp)
  })
})

describe('ci changeset check', () => {
  test('ci.yml runs the changeset check on pull requests against the base branch', () => {
    const ci = readFileSync(join(WORKFLOWS, 'ci.yml'), 'utf8')
    const check = job(ci, 'changeset')
    expect(check).toContain("if: github.event_name == 'pull_request'")
    expect(check).toContain('fetch-depth: 0')
    expect(check).toContain('bun tools/changesets.ts check "origin/$GITHUB_BASE_REF"')
  })
})

describe('release environment', () => {
  // Each publishing job waits in the 'release' environment for the maintainer's
  // approval; npm's trusted publisher is pinned to it too.
  test('only the jobs that publish run in the release environment', () => {
    const text = release()
    for (const name of ['github-release', 'promote', 'npm-publish']) expect(job(text, name)).toMatch(/^ {4}environment: release$/m)
    // Builds, the smoke and the cleanup of a failed prerelease never wait for approval, nor does the registry
    // entry, which follows the npm publish the maintainer approved.
    for (const name of ['check', 'build', 'smoke', 'discard', 'mcp-registry']) expect(job(text, name)).not.toContain('environment:')
    expect([...text.matchAll(/^ {4}environment:/gm)]).toHaveLength(3)
  })
})

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, posix, win32 } from 'node:path'
import { type AsyncGitRunner, GIT_RETRY_AFTER_TIMEOUT_MS, type GitRunner, GitTimeoutError, PROJECT_KEY_STALE_MS, PROJECT_KEY_TTL_MS, ROOT_RETRY_AFTER_TIMEOUT_MS, asyncGitRunnerWithTimeout, createProjectKeyResolver, gitRunnerWithTimeout, nativeTopLevel, remoteSlug, resolveProjectKey, resolveProjectKeyAsync } from '../../store/project-key'

let root: string
beforeEach(() => {
  // native expands Windows 8.3 short names (RUNNER~1), as git does.
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sam-project-')))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'ignore', stderr: 'pipe' })
  if (!result.success) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`)
}

test.each([
  ['git@github.com:acme/widgets.git', 'github.com/acme/widgets'],
  ['github.com:acme/widgets.git', 'github.com/acme/widgets'],
  ['https://github.com/acme/widgets', 'github.com/acme/widgets'],
  ['https://user:hunter2@GitLab.Example.com/group/sub/widgets.git', 'gitlab.example.com/group/sub/widgets'],
  ['ssh://git@github.com:22/acme/widgets.git/', 'github.com/acme/widgets'],
])('remote %s gives slug %s', (url, slug) => {
  expect(remoteSlug(url)).toBe(slug)
})

test('the same org/repo on two hosts gives two keys', () => {
  expect(remoteSlug('git@github.com:acme/widgets.git')).not.toBe(remoteSlug('git@gitlab.com:acme/widgets.git'))
})

test.each(['https://example.com/', '/srv/git/acme/widgets.git', 'file:///srv/git/acme/widgets.git'])(
  '%s gives no slug: no org/repo path, or no host',
  (url) => {
    expect(remoteSlug(url)).toBeNull()
  },
)

test('a repo whose remote is a filesystem path keys on its top level', () => {
  git(root, 'init', '-q')
  git(root, 'remote', 'add', 'origin', '/srv/git/acme/widgets.git')
  expect(resolveProjectKey(root)).toMatchObject({ key: root, kind: 'git-root' })
})

test('a git repo with a remote keys on the slug, from any subdirectory', () => {
  git(root, 'init', '-q')
  git(root, 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git')
  const nested = join(root, 'src', 'deep')
  mkdirSync(nested, { recursive: true })

  expect(resolveProjectKey(nested)).toEqual({ key: 'github.com/acme/widgets', kind: 'git-remote', displayName: 'widgets' })
})

test('a git repo without a remote keys on its top level', () => {
  git(root, 'init', '-q')
  const nested = join(root, 'pkg')
  mkdirSync(nested)
  expect(resolveProjectKey(nested)).toMatchObject({ key: root, kind: 'git-root' })
})

test('a directory outside git keys on the path itself', () => {
  expect(resolveProjectKey(root)).toEqual({ key: root, kind: 'path', displayName: basename(root) })
})

test('a cwd that no longer exists still resolves, to its path', () => {
  const gone = join(root, 'deleted')
  expect(resolveProjectKey(gone)).toMatchObject({ key: gone, kind: 'path' })
})

test('a real git timeout is reported as GitTimeoutError, not as "no repo"', () => {
  expect(() => gitRunnerWithTimeout(1)(tmpdir(), ['-c', 'alias.slow=!sleep 1', 'slow'])).toThrow(GitTimeoutError)
})

test('a timeout is retried once, and the path key it falls back to is kept only until git is asked again a little later', () => {
  let timeouts = 2
  const calls: string[] = []
  const flaky: GitRunner = (cwd, args) => {
    calls.push(`${cwd} ${args[0]}`)
    if (timeouts > 0) {
      timeouts--
      throw new GitTimeoutError(500)
    }
    return args[0] === 'config' ? 'git@github.com:acme/widgets.git' : null
  }
  let clock = 0
  const resolve = createProjectKeyResolver(flaky, { now: () => clock })
  expect(resolve('/a')).toMatchObject({ key: '/a', kind: 'path' })
  clock = GIT_RETRY_AFTER_TIMEOUT_MS + 1
  expect(resolve('/a')).toMatchObject({ key: 'github.com/acme/widgets', kind: 'git-remote' })
  expect(resolve('/a')).toMatchObject({ kind: 'git-remote' })
  expect(calls).toEqual(['/a config', '/a config', '/a config'])
})

test('a folder whose git keeps timing out is asked twice, not once per event, until the retry time has passed', () => {
  let calls = 0
  const stuck: GitRunner = () => {
    calls += 1
    throw new GitTimeoutError(3_000)
  }
  let clock = 0
  const resolve = createProjectKeyResolver(stuck, { withRoot: true, now: () => clock })
  for (let event = 0; event < 200; event += 1) expect(resolve('/slow')).toMatchObject({ key: '/slow', kind: 'path' })
  for (let prompt = 0; prompt < 50; prompt += 1) expect(resolve.keyOnly('/slow').kind).toBe('path')
  expect(calls).toBe(2)
  clock = GIT_RETRY_AFTER_TIMEOUT_MS + 1
  resolve('/slow')
  resolve('/slow')
  expect(calls).toBe(4)
})

test('the key alone remembers a timeout too, so a prompt does not wait on a stuck git every time', () => {
  let calls = 0
  const stuck: GitRunner = () => {
    calls += 1
    throw new GitTimeoutError(3_000)
  }
  let clock = 0
  const resolve = createProjectKeyResolver(stuck, { now: () => clock })
  for (let prompt = 0; prompt < 50; prompt += 1) expect(resolve.keyOnly('/slow')).toMatchObject({ key: '/slow', kind: 'path' })
  expect(calls).toBe(1)
  clock = GIT_RETRY_AFTER_TIMEOUT_MS + 1
  resolve.keyOnly('/slow')
  expect(calls).toBe(2)
})

test('a key git already gave is not replaced by the path key when a later lookup times out', () => {
  let stuck = false
  const fake: GitRunner = (_cwd, args) => {
    if (stuck) throw new GitTimeoutError(3_000)
    return args[0] === 'config' ? 'git@github.com:acme/widgets.git' : null
  }
  const resolve = createProjectKeyResolver(fake, { withRoot: true, now: () => 0 })
  expect(resolve.keyOnly('/a').key).toBe('github.com/acme/widgets')
  stuck = true
  // The capture path has no key of its own yet and git is stuck: it uses the one a read just found, as later reads do.
  expect(resolve('/a')).toMatchObject({ key: 'github.com/acme/widgets', kind: 'git-remote' })
  expect(resolve.keyOnly('/a').key).toBe('github.com/acme/widgets')
})

test('a history walk that timed out is not repeated at every refresh of the key', () => {
  const calls: string[] = []
  const fake: GitRunner = (_cwd, args) => {
    calls.push(args[0]!)
    if (args[0] === 'config') return 'git@github.com:me/kinfold.git'
    if (args[0] === 'rev-list') throw new GitTimeoutError(3_000)
    return null
  }
  let clock = 0
  const resolver = createProjectKeyResolver(fake, { withRoot: true, now: () => clock })
  expect(resolver('/big')).toEqual({ key: 'github.com/me/kinfold', kind: 'git-remote', displayName: 'kinfold' })
  for (let refresh = 1; refresh <= 5; refresh += 1) {
    clock = refresh * (PROJECT_KEY_TTL_MS + 1)
    expect(resolver('/big').key).toBe('github.com/me/kinfold')
  }
  expect(calls.filter((call) => call === 'rev-list')).toHaveLength(1)
  clock = ROOT_RETRY_AFTER_TIMEOUT_MS + 1
  resolver('/big')
  expect(calls.filter((call) => call === 'rev-list')).toHaveLength(2)
})

test('the resolver runs git once per cwd', () => {
  const calls: string[] = []
  const fake: GitRunner = (cwd, args) => {
    calls.push(`${cwd} ${args.join(' ')}`)
    return args[0] === 'config' ? 'git@github.com:acme/widgets.git' : null
  }
  const resolve = createProjectKeyResolver(fake)
  resolve('/a')
  resolve('/a')
  resolve('/b')
  expect(calls).toEqual(['/a config --get remote.origin.url', '/b config --get remote.origin.url'])
})

test("git's slash-form top level and the path key of the same folder are one key, on Windows and on POSIX", () => {
  // git prints C:/Users/me/proj on Windows; a cwd arrives as C:\Users\me\proj.
  expect(nativeTopLevel('C:/Users/me/proj', win32.normalize)).toBe('C:\\Users\\me\\proj')
  expect(nativeTopLevel('/home/me/proj', posix.normalize)).toBe('/home/me/proj')
})

test('a git root keys the same as the path key a git timeout falls back to', () => {
  git(root, 'init', '-q')
  const fromGit = resolveProjectKey(root)
  const timedOut = createProjectKeyResolver(() => {
    throw new GitTimeoutError(500)
  })(root)
  expect(fromGit.kind).toBe('git-root')
  expect(timedOut.kind).toBe('path')
  expect(fromGit.key).toBe(timedOut.key)
  expect(fromGit.displayName).toBe(timedOut.displayName)
})

function commit(cwd: string, message: string): string {
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', message)
  return Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd }).stdout.toString().trim()
}

test('asked for it, a repo names its first commit, which stays the same across a renamed remote and later commits', () => {
  git(root, 'init', '-q')
  git(root, 'remote', 'add', 'origin', 'git@github.com:me/shared-agent-memory.git')
  const first = commit(root, 'first')
  commit(root, 'second')
  expect(resolveProjectKey(root, undefined, { withRoot: true })).toMatchObject({ key: 'github.com/me/shared-agent-memory', rootCommit: first })
  git(root, 'remote', 'set-url', 'origin', 'git@github.com:me/kinfold.git')
  expect(resolveProjectKey(root, undefined, { withRoot: true })).toMatchObject({ key: 'github.com/me/kinfold', rootCommit: first })
  // The hook's fallback never asks: one git call fewer on its budget.
  expect(resolveProjectKey(root)).not.toHaveProperty('rootCommit')
})

test('a repo with no commits yet, and a folder outside git, have no first commit', () => {
  git(root, 'init', '-q')
  expect(resolveProjectKey(root, undefined, { withRoot: true })).not.toHaveProperty('rootCommit')
  const plain = realpathSync.native(mkdtempSync(join(tmpdir(), 'sam-plain-')))
  try {
    expect(resolveProjectKey(plain, undefined, { withRoot: true })).toEqual({ key: plain, kind: 'path', displayName: basename(plain) })
  } finally {
    rmSync(plain, { recursive: true, force: true })
  }
})

test('the daemon resolver asks git again after a while, so a renamed remote is seen without a restart', () => {
  git(root, 'init', '-q')
  git(root, 'remote', 'add', 'origin', 'git@github.com:me/shared-agent-memory.git')
  let clock = 0
  const resolver = createProjectKeyResolver(undefined, { withRoot: true, now: () => clock })
  expect(resolver(root).key).toBe('github.com/me/shared-agent-memory')
  git(root, 'remote', 'set-url', 'origin', 'git@github.com:me/kinfold.git')
  expect(resolver(root).key).toBe('github.com/me/shared-agent-memory')
  clock = PROJECT_KEY_TTL_MS + 1
  expect(resolver(root).key).toBe('github.com/me/kinfold')
})

test('the first commit is asked once per folder, a refresh asks only for the remote, and a slow history walk keeps the key', () => {
  const calls: string[] = []
  let slow = false
  const fake: GitRunner = (_cwd, args) => {
    calls.push(args[0]!)
    if (args[0] === 'config') return 'git@github.com:me/kinfold.git'
    if (args[0] === 'rev-list') {
      if (slow) throw new GitTimeoutError(1)
      return 'a'.repeat(40)
    }
    return null
  }
  let clock = 0
  const resolver = createProjectKeyResolver(fake, { withRoot: true, now: () => clock })
  expect(resolver('/w')).toMatchObject({ key: 'github.com/me/kinfold', rootCommit: 'a'.repeat(40) })
  clock = PROJECT_KEY_TTL_MS + 1
  expect(resolver('/w')).toMatchObject({ key: 'github.com/me/kinfold', rootCommit: 'a'.repeat(40) })
  expect(calls.filter((call) => call === 'rev-list')).toHaveLength(1)
  slow = true
  expect(resolveProjectKey('/w', fake, { withRoot: true })).toEqual({ key: 'github.com/me/kinfold', kind: 'git-remote', displayName: 'kinfold' })
})

test("the key alone never walks the history for the first commit, and reuses a key the resolver already holds", () => {
  const calls: string[] = []
  const fake: GitRunner = (cwd, args) => {
    calls.push(`${cwd} ${args[0]}`)
    if (args[0] === 'config') return 'git@github.com:acme/widgets.git'
    return args[0] === 'rev-list' ? 'a'.repeat(40) : null
  }
  const resolve = createProjectKeyResolver(fake, { withRoot: true })
  expect(resolve.keyOnly('/a')).toEqual({ key: 'github.com/acme/widgets', kind: 'git-remote', displayName: 'widgets' })
  expect(calls).toEqual(['/a config'])
  expect(resolve('/b').rootCommit).toBe('a'.repeat(40))
  calls.length = 0
  expect(resolve.keyOnly('/b').key).toBe('github.com/acme/widgets')
  expect(calls).toEqual([])
})

/** A folder whose remote can be renamed, with every git call recorded by whether it held the thread. */
function refreshRig() {
  const rig = { clock: 0, remote: 'git@github.com:me/old.git', held: [] as string[], background: [] as string[], stuck: false, slowWalk: false }
  const answer = (args: readonly string[]): string | null => {
    if (rig.stuck || (rig.slowWalk && args[0] === 'rev-list')) throw new GitTimeoutError(3_000)
    return args[0] === 'config' ? rig.remote : args[0] === 'rev-list' ? 'a'.repeat(40) : null
  }
  const git: GitRunner = (_cwd, args) => (rig.held.push(args[0]!), answer(args))
  const refreshGit: AsyncGitRunner = async (_cwd, args) => (rig.background.push(args[0]!), answer(args))
  return Object.assign(rig, { resolve: createProjectKeyResolver(git, { withRoot: true, now: () => rig.clock, refreshGit }) })
}

test('the first commit is looked for in the background: the first capture does not wait for the walk, and the next one has it', async () => {
  const rig = refreshRig()
  for (let event = 0; event < 5; event += 1) expect(rig.resolve('/a')).toEqual({ key: 'github.com/me/old', kind: 'git-remote', displayName: 'old' })
  await Bun.sleep(0)
  expect(rig.resolve('/a')).toMatchObject({ key: 'github.com/me/old', rootCommit: 'a'.repeat(40) })
  expect(rig.held).toEqual(['config'])
  expect(rig.background).toEqual(['rev-list'])
})

test('a background walk that times out leaves the key as it is and is not tried again for a while', async () => {
  const rig = refreshRig()
  rig.slowWalk = true
  rig.resolve('/a')
  await Bun.sleep(0)
  for (let refresh = 1; refresh <= 3; refresh += 1) {
    rig.clock = refresh * (PROJECT_KEY_TTL_MS + 1)
    expect(rig.resolve('/a')).not.toHaveProperty('rootCommit')
    await Bun.sleep(0)
  }
  expect(rig.background).toEqual(['rev-list'])
  rig.slowWalk = false
  rig.clock = ROOT_RETRY_AFTER_TIMEOUT_MS + 1
  rig.resolve('/a')
  await Bun.sleep(0)
  expect(rig.resolve('/a').rootCommit).toBe('a'.repeat(40))
})

test('past its refresh time a known key answers at once and git is asked in the background, once', async () => {
  const rig = refreshRig()
  expect(rig.resolve.keyOnly('/a').key).toBe('github.com/me/old')
  rig.held.length = 0
  rig.remote = 'git@github.com:me/new.git'
  rig.clock = PROJECT_KEY_TTL_MS + 1
  for (let prompt = 0; prompt < 5; prompt += 1) expect(rig.resolve.keyOnly('/a').key).toBe('github.com/me/old')
  await Bun.sleep(0)
  // The renamed remote is seen from the next prompt on.
  expect(rig.resolve.keyOnly('/a').key).toBe('github.com/me/new')
  expect(rig.background).toEqual(['config'])
  expect(rig.held).toEqual([])
})

test('a capture past the refresh time uses the key the background refresh just got, and otherwise asks git itself', async () => {
  const rig = refreshRig()
  rig.resolve('/a')
  rig.held.length = 0
  rig.remote = 'git@github.com:me/new.git'
  rig.clock = PROJECT_KEY_TTL_MS + 1
  rig.resolve.keyOnly('/a')
  await Bun.sleep(0)
  expect(rig.resolve('/a')).toMatchObject({ key: 'github.com/me/new', rootCommit: 'a'.repeat(40) })
  expect(rig.held).toEqual([])
  // With no refresh before it, a capture never files an event under a key past its time.
  rig.remote = 'git@github.com:me/newer.git'
  rig.clock = 2 * PROJECT_KEY_TTL_MS + 2
  expect(rig.resolve('/a').key).toBe('github.com/me/newer')
  expect(rig.held).toEqual(['config'])
})

test('a background refresh that times out keeps the key, waits before the next try, and is no answer for a capture', async () => {
  const rig = refreshRig()
  rig.resolve('/a')
  await Bun.sleep(0)
  rig.held.length = 0
  rig.background.length = 0
  rig.stuck = true
  rig.clock = PROJECT_KEY_TTL_MS + 1
  rig.resolve.keyOnly('/a')
  await Bun.sleep(0)
  for (let prompt = 0; prompt < 5; prompt += 1) expect(rig.resolve.keyOnly('/a').key).toBe('github.com/me/old')
  await Bun.sleep(0)
  expect(rig.background).toEqual(['config'])
  rig.stuck = false
  rig.remote = 'git@github.com:me/new.git'
  expect(rig.resolve('/a').key).toBe('github.com/me/new')
  expect(rig.held).toEqual(['config'])
})

test('a key long past its time is not served: the folder may hold another repo by now', () => {
  const rig = refreshRig()
  rig.resolve.keyOnly('/a')
  rig.held.length = 0
  rig.remote = 'git@github.com:me/new.git'
  rig.clock = PROJECT_KEY_TTL_MS + PROJECT_KEY_STALE_MS + 1
  expect(rig.resolve.keyOnly('/a').key).toBe('github.com/me/new')
  expect(rig.held).toEqual(['config'])
  expect(rig.background).toEqual([])
})

test('the path key a timeout left is not served past its time: git is asked again', () => {
  const rig = refreshRig()
  rig.stuck = true
  expect(rig.resolve.keyOnly('/a').kind).toBe('path')
  rig.stuck = false
  rig.clock = GIT_RETRY_AFTER_TIMEOUT_MS + 1
  expect(rig.resolve.keyOnly('/a').key).toBe('github.com/me/old')
})

test('the background lookup names a folder exactly as the one that waits: remote, git root and plain folder', async () => {
  const background = asyncGitRunnerWithTimeout(20_000)
  const same = async (cwd: string): Promise<string> => {
    const waited = resolveProjectKey(cwd, gitRunnerWithTimeout(20_000))
    expect(await resolveProjectKeyAsync(cwd, background)).toEqual(waited)
    return waited.kind
  }
  expect(await same(root)).toBe('path')
  git(root, 'init', '-q')
  const nested = join(root, 'pkg')
  mkdirSync(nested)
  expect(await same(nested)).toBe('git-root')
  git(root, 'remote', 'add', 'origin', '/srv/git/acme/widgets.git')
  expect(await same(nested)).toBe('git-root')
  git(root, 'remote', 'set-url', 'origin', 'git@github.com:acme/widgets.git')
  expect(await same(nested)).toBe('git-remote')
})

import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ALWAYS_RUN, changedFiles, preloadFiles, select } from './affected-tests'
import { GROUPS } from './check-layers'

const ROOT = join(import.meta.dir, '..')
const repos: string[] = []

const git = (cwd: string, ...args: string[]): void => {
  const run = Bun.spawnSync(['git', '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd })
  if (run.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr.toString()}`)
}

const write = (root: string, path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

/** A repo with `path` committed on main, then a branch `work` checked out. */
const repo = (path: string): string => {
  const root = mkdtempSync(join(tmpdir(), 'affected-tests-'))
  repos.push(root)
  git(root, 'init', '-q', '-b', 'main')
  write(root, path, 'export const a = 1\n')
  git(root, 'add', '.')
  git(root, 'commit', '-q', '-m', 'base')
  git(root, 'checkout', '-q', '-b', 'work')
  return root
}

afterEach(() => {
  for (const root of repos.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('affected-tests', () => {
  test('a ui change runs ui tests and the always-run folders', () => {
    expect(select(['src/ui/dashboard/src/app.tsx'])).toMatchObject({ kind: 'some', folders: ['./src/ui/tests', ...ALWAYS_RUN] })
  })

  test('a plugins change runs plugins, controllers and ui tests', () => {
    const selection = select(['src/plugins/agents/a.ts'])
    expect(selection.kind === 'some' && selection.folders).toEqual(['./src/plugins/tests', './src/controllers/tests', './src/ui/tests', ...ALWAYS_RUN])
  })

  test('two groups run from the lower one up', () => {
    const selection = select(['src/ui/a.ts', 'src/resources/b.ts'])
    expect(selection.kind === 'some' && selection.folders).toEqual(['./src/resources/tests', './src/plugins/tests', './src/controllers/tests', './src/ui/tests', ...ALWAYS_RUN])
  })

  test('a change to a test file selects by the group it sits in', () => {
    const selection = select(['src/controllers/tests/x.test.ts'])
    expect(selection.kind === 'some' && selection.folders).toEqual(['./src/controllers/tests', './src/ui/tests', ...ALWAYS_RUN])
  })

  test('a rename across groups counts both', () => {
    const root = repo('src/plugins/x.ts')
    mkdirSync(join(root, 'src/controllers'), { recursive: true })
    git(root, 'mv', 'src/plugins/x.ts', 'src/controllers/x.ts')
    git(root, 'commit', '-q', '-m', 'move')
    const changed = changedFiles('main', root)
    expect([...changed].sort()).toEqual(['src/controllers/x.ts', 'src/plugins/x.ts'])
    const selection = select(changed)
    expect(selection.kind === 'some' && selection.folders[0]).toBe('./src/plugins/tests')
  })

  test('a base git cannot resolve throws with git’s message', () => {
    const root = repo('src/ui/a.ts')
    expect(() => changedFiles('no-such-base', root)).toThrow(/no-such-base/)
  })

  test.each([
    'tools/a.ts',
    'test/preload.ts',
    'scripts/install.sh',
    'npm/kinfold/launcher.js',
    'package.json',
    'bun.lock',
    '.bun-version',
    'bunfig.toml',
    'tsconfig.json',
    '.github/workflows/ci.yml',
    'src/version.ts',
    'src/other/a.ts',
    'new-file.txt',
  ])('whole-suite path %s', (path) => {
    const selection = select([path])
    expect(selection.kind).toBe('all')
    expect(selection.reason).toContain(path)
  })

  test('a whole-suite path wins over group changes', () => {
    expect(select(['src/ui/a.ts', 'README.md', 'tools/a.ts']).kind).toBe('all')
  })

  test('ignored paths select nothing beyond the always-run folders', () => {
    expect(select(['.changeset/x.md', 'README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE', 'docs/a.md', 'assets/demo.gif', '.gitignore', '.gitattributes'])).toMatchObject({ kind: 'some', folders: [...ALWAYS_RUN] })
    expect(select([])).toMatchObject({ kind: 'some', folders: [...ALWAYS_RUN] })
  })

  test('an ignored name only matches at the repo root', () => {
    expect(select(['src/ui/README.md']).kind).toBe('some')
    expect(select(['tools/README.md']).kind).toBe('all')
  })

  test('every selected folder exists', () => {
    for (const group of GROUPS) expect(existsSync(join(ROOT, 'src', group, 'tests'))).toBe(true)
    for (const folder of ALWAYS_RUN) expect(existsSync(join(ROOT, folder))).toBe(true)
  })

  test('the CLI prints one folder per line', () => {
    const root = repo('src/ui/a.ts')
    write(root, 'src/ui/a.ts', 'export const a = 2\n')
    git(root, 'commit', '-q', '-am', 'change')
    const run = Bun.spawnSync([process.execPath, join(import.meta.dir, 'affected-tests.ts'), 'main'], { cwd: root })
    expect(run.exitCode).toBe(0)
    expect(run.stdout.toString().trim().split('\n')).toEqual(['./src/ui/tests', ...ALWAYS_RUN])
    expect(run.stderr.toString()).toContain('src/ui/a.ts')
  })

  test('the CLI prints all for a whole-suite change', () => {
    const root = repo('src/ui/a.ts')
    write(root, 'package.json', '{}\n')
    git(root, 'add', '.')
    git(root, 'commit', '-q', '-m', 'change')
    const run = Bun.spawnSync([process.execPath, join(import.meta.dir, 'affected-tests.ts'), 'main'], { cwd: root })
    expect(run.exitCode).toBe(0)
    expect(run.stdout.toString()).toBe('all\n')
  })

  test('a change to a file test/preload.ts loads runs the whole suite', () => {
    const preload = preloadFiles()
    expect(preload.has('src/controllers/dashboard/app-files.ts')).toBe(true)
    expect(preload.has('src/resources/sqlite/keys.ts')).toBe(true)
    expect(select(['src/controllers/dashboard/app-files.ts'], preload)).toMatchObject({ kind: 'all' })
    expect(select(['src/controllers/dashboard/routes.ts'], preload)).toMatchObject({ kind: 'some' })
  })

  test('ci test step checks out full history on pull requests only', () => {
    const ci = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')
    const job = ci.slice(ci.indexOf('\n  test:'), ci.indexOf('\n  types:'))
    expect(job).toContain("fetch-depth: ${{ github.event_name == 'pull_request' && '0' || '1' }}")
    expect(ci.slice(ci.indexOf('\n  types:'))).not.toContain('affected-tests')
  })

  // Runs the Test step's own script from ci.yml in bash, with a stand-in bun
  // that answers the selection and records what `bun test` was given.
  describe('ci test step', () => {
    const script = (): string => {
      const ci = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')
      const job = ci.slice(ci.indexOf('\n  test:'), ci.indexOf('\n  types:'))
      const step = job.slice(job.indexOf('- name: Test\n'))
      const lines = step.slice(step.indexOf('run: |\n') + 'run: |\n'.length).split('\n')
      const body: string[] = []
      for (const line of lines) {
        if (line.trim() !== '' && !line.startsWith(' '.repeat(10))) break
        body.push(line.slice(10))
      }
      return body.join('\n')
    }

    const run = (env: Record<string, string>, selection: string, exit = 0): { code: number | null; args: string[] } => {
      const dir = mkdtempSync(join(tmpdir(), 'ci-step-'))
      repos.push(dir)
      const log = join(dir, 'args')
      write(dir, 'bin/bun', [
        '#!/bin/bash',
        'if [ "$1" = tools/affected-tests.ts ]; then printf "%s" "$FAKE_SELECTION"; exit "$FAKE_EXIT"; fi',
        `if [ "$1" = test ]; then shift; for arg in "$@"; do printf '%s\\n' "$arg" >> ${JSON.stringify(log)}; done; fi`,
      ].join('\n'))
      chmodSync(join(dir, 'bin/bun'), 0o755)
      write(dir, 'step.sh', script())
      // GitHub runs a bash step as `bash --noprofile --norc -eo pipefail`.
      const result = Bun.spawnSync(['bash', '--noprofile', '--norc', '-eo', 'pipefail', join(dir, 'step.sh')], {
        env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, RUNNER_OS: 'Linux', FAKE_SELECTION: selection, FAKE_EXIT: String(exit), ...env },
      })
      return { code: result.exitCode, args: existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((line) => line !== '') : [] }
    }

    const IGNORE = ['--timeout', '20000', '--path-ignore-patterns', '**/*.bench.test.ts']
    // On Windows `bash` can be WSL's launcher, which sees none of these paths.
    const shellTest = process.platform === 'win32' ? test.skip : test
    const PR = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'main' }

    shellTest('a folder list reaches bun test after the ignore flags, carriage returns stripped', () => {
      expect(run(PR, './src/ui/tests\r\n./tools\r\n./test')).toEqual({ code: 0, args: [...IGNORE, './src/ui/tests', './tools', './test'] })
    })

    shellTest('`all` runs the whole suite and is never passed to bun test', () => {
      expect(run(PR, 'all\n')).toEqual({ code: 0, args: IGNORE })
    })

    shellTest('a push runs the whole suite without asking for a selection', () => {
      expect(run({ GITHUB_EVENT_NAME: 'push' }, './src/ui/tests')).toEqual({ code: 0, args: IGNORE })
    })

    shellTest('a failing selection fails the step before any test runs', () => {
      const result = run(PR, '', 1)
      expect(result.code).not.toBe(0)
      expect(result.args).toEqual([])
    })
  })

  test('the CLI fails without a base or with one git cannot resolve', () => {
    const root = repo('src/ui/a.ts')
    const bare = Bun.spawnSync([process.execPath, join(import.meta.dir, 'affected-tests.ts')], { cwd: root })
    expect(bare.exitCode).toBe(2)
    expect(bare.stdout.toString()).toBe('')
    const missing = Bun.spawnSync([process.execPath, join(import.meta.dir, 'affected-tests.ts'), 'origin/no-such'], { cwd: root })
    expect(missing.exitCode).not.toBe(0)
    expect(missing.stdout.toString()).toBe('')
  })
})

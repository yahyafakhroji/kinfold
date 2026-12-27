import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type CodeChecker, RECHECK_MS, createCodeChecker } from '../../code-state/check'
import { gitLines } from '../../code-state/git-lines'
import { memoriesWithFiles, saveCodeMarks } from '../../store/code-state-store'
import { packObservations, readPack } from '../../store/context-store'
import { rebuildProjectPacks } from '../../context/packs'
import { type TempStore, openTempStore } from '../observer/test-support'

const PROJECT = 'example.com/acme/widgets'
const DAY = 86_400_000
const START = 1_790_000_000_000

let temp: TempStore
let repo: string
let logged: string[]
let checker: CodeChecker
let session: number

const git = (...args: string[]): void => {
  const result = Bun.spawnSync(['git', '-C', repo, ...args], { stderr: 'pipe' })
  if (!result.success) throw new Error(result.stderr.toString())
}
const write = (path: string, text: string): void => {
  mkdirSync(dirname(join(repo, path)), { recursive: true })
  writeFileSync(join(repo, path), text)
}
/** Saves everything on `day`. */
const save = (day: number): void => {
  git('add', '-A')
  const date = `@${(START + day * DAY) / 1000} +0000`
  const result = Bun.spawnSync(['git', '-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x'],
    { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }, stderr: 'pipe' })
  if (!result.success) throw new Error(result.stderr.toString())
}
let sequence = 0
const remember = (day: number, title: string, files: string[], facts: string[] = []): number => {
  sequence += 1
  return temp.store.db.query<{ id: number }, Record<string, string | number>>(
    `INSERT INTO observations (project_key, session_id, host, prompt_number, type, title, narrative, facts, files, evidence, source_event_ids, observer_model, content_hash, occurred_at, created_at)
     VALUES ($project, $session, 'claude-code', 1, 'discovery', $title, '', $facts, $files, 'tool-verified', '[]', 'm', $hash, $at, $at) RETURNING id`,
  ).get({ project: PROJECT, session, title, facts: JSON.stringify(facts), files: JSON.stringify(files), hash: `h${sequence}`, at: START + day * DAY })!.id
}
const states = (): unknown[] => temp.store.db.query('SELECT observation_id AS id, files_gone AS gone, names_gone AS names, files FROM observation_code_state ORDER BY id').all()

beforeEach(() => {
  repo = realpathSync.native(mkdtempSync(join(tmpdir(), 'kinfold-code-')))
  git('init', '-q', '-b', 'main')
  git('remote', 'add', 'origin', 'git@example.com:acme/widgets.git')
  temp = openTempStore('kinfold-code-store-')
  temp.store.db.run(`INSERT INTO projects (key, key_kind, display_name, created_at) VALUES ('${PROJECT}', 'git-remote', 'widgets', 1)`)
  session = temp.store.db.query<{ id: number }, [string]>(
    `INSERT INTO sessions (host, host_session_id, project_key, cwd, started_at, last_event_at) VALUES ('claude-code', 's1', '${PROJECT}', ?, 1, ${START + 20 * DAY}) RETURNING id`).get(repo)!.id
  logged = []
  checker = createCodeChecker({ db: temp.store.db, log: (line) => logged.push(line), now: () => START + 20 * DAY })
  write('src/parser.ts', 'export function parseLegacyRow() { return 1 }\n// a parser for rows of the older kind\n')
  write('src/kept.ts', 'export const MAX_ROWS = 5\nexport function keepRow() {}\n')
  save(0)
})
afterEach(() => {
  temp.cleanup()
  rmSync(repo, { recursive: true, force: true })
})

test('a memory whose only file was deleted is marked, and one with a file left is not', async () => {
  const gone = remember(1, 'The parser skips blank rows', ['src/parser.ts'])
  const half = remember(1, 'Rows are capped', ['src/parser.ts', 'src/kept.ts'])
  remember(1, 'Kept is fine', ['src/kept.ts'])
  rmSync(join(repo, 'src/parser.ts'))
  save(2)
  await checker.tick()
  const files = JSON.stringify([{ path: 'src/parser.ts', to: null }])
  expect(states()).toEqual([{ id: gone, gone: 1, names: '[]', files }, { id: half, gone: 0, names: '[]', files }])
})

test('a renamed file is noted under its new name and does not count as gone', async () => {
  const id = remember(1, 'The parser skips blank rows', [`${repo}/src/parser.ts:12`])
  renameSync(join(repo, 'src/parser.ts'), join(repo, 'src/reader.ts'))
  save(2)
  await checker.tick()
  expect(states()).toEqual([{ id, gone: 0, names: '[]', files: JSON.stringify([{ path: 'src/parser.ts', to: 'src/reader.ts' }]) }])
})

test('a deletion that is not in a commit, or came before the memory, says nothing', async () => {
  rmSync(join(repo, 'src/parser.ts'))
  save(1)
  remember(2, 'The old parser is gone', ['src/parser.ts'])
  remember(2, 'Kept is fine', ['src/kept.ts'])
  rmSync(join(repo, 'src/kept.ts'))
  await checker.tick()
  expect(states()).toEqual([])
})

test('a file deleted on this branch and still on the default branch is not gone', async () => {
  remember(1, 'The parser skips blank rows', ['src/parser.ts'], ['parseLegacyRow returns 1'])
  git('checkout', '-q', '-b', 'topic')
  rmSync(join(repo, 'src/parser.ts'))
  save(2)
  await checker.tick()
  expect(states()).toEqual([])
})

test('a name that was in the code and is nowhere now is noted; one never in the code is not', async () => {
  const id = remember(-1, 'keepRow and dropRow run first', ['src/kept.ts'], ['MAX_ROWS is 5, OpenRouter is not used'])
  write('src/kept.ts', 'export function keepRow() {}\n')
  save(2)
  await checker.tick()
  expect(states()).toEqual([{ id, gone: 0, names: '["MAX_ROWS"]', files: '[]' }])
})

test('a name the memory saw taken out is not noted: the first commit after it is the work it describes', async () => {
  remember(1, 'MAX_ROWS was removed', ['src/kept.ts'])
  write('src/kept.ts', 'export function keepRow() {}\n')
  save(2)
  await checker.tick()
  expect(states()).toEqual([])
})

test('when the code is too large to read for names, files are still judged', async () => {
  checker = createCodeChecker({
    db: temp.store.db, log: (line) => logged.push(line), now: () => START + 20 * DAY,
    git: (cwd, args, onLine) => (args[0] === 'grep' ? Promise.reject(new Error('git grep printed too much')) : gitLines(cwd, args, onLine)),
  })
  const id = remember(1, 'parseLegacyRow skips blank rows', ['src/parser.ts'])
  rmSync(join(repo, 'src/parser.ts'))
  save(2)
  await checker.tick()
  expect(states()).toEqual([expect.objectContaining({ id, gone: 1, names: '[]' })])
  expect(logged).toEqual(['code check skipped names: git grep printed too much', 'code check marked=1 cleared=0'])
})

test('one cited file that cannot be judged keeps a memory from counting as gone', async () => {
  for (const other of ['src/not-saved-yet.ts', '/etc/hosts', 'dist/out.js']) remember(1, `The parser and ${other}`, ['src/parser.ts', other])
  const withChangeset = remember(1, 'The parser, released', ['src/parser.ts', '.changeset/brave-cats.md'])
  rmSync(join(repo, 'src/parser.ts'))
  save(2)
  await checker.tick()
  expect((states() as { id: number; gone: number }[]).filter(({ gone }) => gone === 1).map(({ id }) => id)).toEqual([withChangeset])
})

test('a path that may be relative to a subfolder is not called deleted', async () => {
  write('packages/a/src/parser.ts', 'export const inPackage = 1\n')
  save(1)
  remember(1.5, 'The package parser', ['src/parser.ts'])
  rmSync(join(repo, 'src/parser.ts'))
  save(2)
  await checker.tick()
  expect(states()).toEqual([])
})

test('a rename limit in the user\'s git config does not turn renames into deletions', async () => {
  const body = (name: string): string => Array.from({ length: 30 }, (_, i) => `export const ${name}${i} = ${i}`).join('\n')
  for (const name of ['one', 'two', 'three']) write(`lib/${name}.ts`, body(name))
  save(1)
  git('config', 'diff.renameLimit', '1')
  remember(1.5, 'The lib files', ['lib/one.ts', 'lib/two.ts', 'lib/three.ts'])
  for (const name of ['one', 'two', 'three']) {
    rmSync(join(repo, `lib/${name}.ts`))
    write(`core/new-${name}.ts`, `${body(name)}\nexport const extra = '${name}'\n`)
  }
  save(2)
  await checker.tick()
  expect((states() as { gone: number; files: string }[]).map(({ gone, files }) => [gone, JSON.parse(files).map(({ to }: { to: string }) => to)])).toEqual([[0, ['core/new-one.ts', 'core/new-two.ts', 'core/new-three.ts']]])
})

test('a trunk under another name counts as the default branch', async () => {
  git('branch', '-m', 'develop')
  remember(1, 'The parser skips blank rows', ['src/parser.ts'])
  git('checkout', '-q', '-b', 'topic')
  rmSync(join(repo, 'src/parser.ts'))
  save(2)
  await checker.tick()
  expect(states()).toEqual([])
})

test('a default branch the remote has not seen yet still counts', async () => {
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  write('src/unpushed.ts', 'export const unpushed = 1\n')
  save(1)
  remember(1.5, 'The unpushed file', ['src/unpushed.ts'])
  git('checkout', '-q', '-b', 'topic')
  rmSync(join(repo, 'src/unpushed.ts'))
  save(2)
  await checker.tick()
  expect(states()).toEqual([])
})

test('a default branch known only from the remote counts', async () => {
  remember(1, 'The parser skips blank rows', ['src/parser.ts'])
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('branch', '-m', 'topic')
  rmSync(join(repo, 'src/parser.ts'))
  save(2)
  await checker.tick()
  expect(states()).toEqual([])
})

test('a file git no longer tracks and is still on disk is not deleted', async () => {
  remember(1, 'The parser skips blank rows', ['src/parser.ts'])
  git('rm', '-q', '--cached', 'src/parser.ts')
  write('.gitignore', 'src/parser.ts\n')
  save(2)
  await checker.tick()
  expect(states()).toEqual([])
})

test('a name after an escape such as \\n is still in the code', async () => {
  remember(-1, 'MAX_ROWS caps it', ['src/kept.ts'])
  write('src/kept.ts', 'export const text = "\\nMAX_ROWS"\n')
  save(2)
  await checker.tick()
  expect(states()).toEqual([])
})

test('names are not judged in a repo with submodules, whose code git grep does not read', async () => {
  remember(-1, 'MAX_ROWS caps it', ['src/kept.ts'])
  write('.gitmodules', '')
  write('src/kept.ts', 'export function keepRow() {}\n')
  save(2)
  await checker.tick()
  expect(states()).toEqual([])
})

test('a store that cannot be read is logged, not thrown', async () => {
  temp.store.db.run('ALTER TABLE sessions RENAME TO away')
  await checker.tick()
  expect(logged).toEqual([expect.stringContaining('code check failed: ')])
  temp.store.db.run('ALTER TABLE away RENAME TO sessions')
})

test('a name still in the code next to a $ or a -, or in a file git shows no diff for, is not gone', async () => {
  write('run.sh', 'echo maxRetries leftOver topHeight snapName\n')
  save(1)
  remember(1.2, 'maxRetries, leftOver, topHeight and snapName', ['run.sh'])
  write('.gitattributes', '*.snap -diff\n')
  write('a.snap', 'snapName\n')
  save(2)
  write('run.sh', 'echo "$maxRetries"; leftOver--; calc(100%-topHeight)\n')
  save(3)
  await checker.tick()
  expect(states()).toEqual([])
})

test('a mention taken out of a document or a changeset is not code that left', async () => {
  write('README.md', 'Uses OpenRouter\n')
  write('.changeset/x.md', 'adds retry_budget_hint\n')
  write('docs/README', 'Uses DocsOnlyName\n')
  write('notes.txt', 'TextOnlyName\n')
  save(1)
  remember(1.2, 'OpenRouter needs retry_budget_hint, DocsOnlyName and TextOnlyName', ['src/kept.ts'])
  write('src/other.ts', 'export const other = 1\n')
  save(1.5)
  for (const path of ['README.md', 'docs/README', 'notes.txt']) rmSync(join(repo, path))
  rmSync(join(repo, '.changeset'), { recursive: true })
  save(2)
  await checker.tick()
  expect(states()).toEqual([])
})

test('a name check that fails keeps the names found before', async () => {
  let broken = false
  let clock = START + 20 * DAY
  checker = createCodeChecker({
    db: temp.store.db, log: (line) => logged.push(line), now: () => clock,
    git: (cwd, args, onLine) => (broken && args[0] === 'grep' ? Promise.reject(new Error('git grep timed out')) : gitLines(cwd, args, onLine)),
  })
  remember(-1, 'MAX_ROWS caps it', ['src/kept.ts'])
  write('src/kept.ts', 'export function keepRow() {}\n')
  save(2)
  await checker.tick()
  const before = states()
  expect(before).toHaveLength(1)
  broken = true
  clock += RECHECK_MS
  await checker.tick()
  expect(states()).toEqual(before)
})

test('a memory stored after the last look is checked within the hour, though no branch moved', async () => {
  let clock = START + 20 * DAY
  checker = createCodeChecker({ db: temp.store.db, log: (line) => logged.push(line), now: () => clock })
  remember(1, 'Kept is fine', ['src/kept.ts'])
  rmSync(join(repo, 'src/parser.ts'))
  save(2)
  await checker.tick()
  const late = remember(1, 'The parser skips blank rows', ['src/parser.ts'])
  clock += RECHECK_MS - 1
  await checker.tick()
  expect(states()).toEqual([])
  clock += 1
  await checker.tick()
  expect(states()).toEqual([expect.objectContaining({ id: late, gone: 1 })])
})

test('a memory whose files were rewritten while git ran gets no mark', () => {
  const id = remember(1, 'The parser skips blank rows', ['src/parser.ts'])
  const checked = memoriesWithFiles(temp.store.db, PROJECT, 10)
  temp.store.db.query('UPDATE observations SET files = ? WHERE id = ?').run('["<redacted>"]', id)
  saveCodeMarks(temp.store.db, checked, new Map([[id, { filesGone: true, namesGone: [], files: [{ path: 'src/parser.ts', to: null }] }]]))
  expect(states()).toEqual([])
})

test('the mark goes when the file comes back', async () => {
  remember(1, 'The parser skips blank rows', ['src/parser.ts'])
  rmSync(join(repo, 'src/parser.ts'))
  save(2)
  await checker.tick()
  expect(states()).toHaveLength(1)
  write('src/parser.ts', 'back')
  save(3)
  await checker.tick()
  expect(states()).toEqual([])
})

test('a changed mark rebuilds the stored packs; the same HEAD is not read twice', async () => {
  remember(1, 'The parser skips blank rows', ['src/parser.ts'])
  rebuildProjectPacks(temp.store.db, PROJECT, START + 2 * DAY)
  expect(readPack(temp.store.db, PROJECT, 'claude-code')!.body).not.toContain('files were deleted')
  rmSync(join(repo, 'src/parser.ts'))
  save(2)
  await checker.tick()
  expect(readPack(temp.store.db, PROJECT, 'claude-code')!.body).toContain('(its files were deleted)')
  expect(packObservations(temp.store.db, PROJECT, 5)[0]!.filesGone).toBe(1)
  expect(logged).toEqual(['code check marked=1 cleared=0'])
  temp.store.db.run('DELETE FROM observation_code_state')
  await checker.tick()
  expect(states()).toEqual([])
})

test('a folder that is gone, is not git, or now holds another repo is left alone', async () => {
  remember(1, 'The parser skips blank rows', ['src/parser.ts'])
  rmSync(join(repo, 'src/parser.ts'))
  save(2)
  git('remote', 'set-url', 'origin', 'git@example.com:other/thing.git')
  await checker.tick()
  rmSync(join(repo, '.git'), { recursive: true })
  await checker.tick()
  rmSync(repo, { recursive: true })
  await checker.tick()
  expect(states()).toEqual([])
})

test('a partial clone is read without fetching what it lacks', async () => {
  const clone = realpathSync.native(mkdtempSync(join(tmpdir(), 'kinfold-partial-')))
  try {
    git('config', 'uploadpack.allowFilter', 'true')
    write('src/kept.ts', 'export function keepRow() {}\n')
    save(2)
    const cloned = Bun.spawnSync(['git', 'clone', '-q', '--no-checkout', '--filter=blob:none', `file://${repo}`, clone], { stderr: 'pipe' })
    expect(cloned.success).toBe(true)
    const missing = (): number => Bun.spawnSync(['git', '-C', clone, 'rev-list', '--objects', '--all', '--missing=print']).stdout.toString().split('\n').filter((line) => line.startsWith('?')).length
    const before = missing()
    expect(before).toBeGreaterThan(0)
    for (const args of [['log', '-p', '--format=@%ct', 'HEAD'], ['grep', '-hoaE', '-e', 'keepRow', 'HEAD']]) {
      expect(await gitLines(clone, args, () => {}).then(() => 'read', () => 'refused')).toBe('refused')
    }
    expect(missing()).toBe(before)
  } finally {
    rmSync(clone, { recursive: true, force: true })
  }
})

test('a store closed while git ran is not touched', async () => {
  let open = true
  checker = createCodeChecker({ db: temp.store.db, log: (line) => logged.push(line), now: () => START + 20 * DAY, open: () => open })
  remember(1, 'The parser skips blank rows', ['src/parser.ts'])
  rmSync(join(repo, 'src/parser.ts'))
  save(2)
  const running = checker.tick()
  open = false
  await running
  expect(states()).toEqual([])
  expect(logged).toEqual([])
})

test('the mark goes with its memory, and when the memory is rewritten', async () => {
  const first = remember(1, 'The parser skips blank rows', ['src/parser.ts'])
  const second = remember(1, 'The parser trims cells', ['src/parser.ts'])
  rmSync(join(repo, 'src/parser.ts'))
  save(2)
  await checker.tick()
  temp.store.db.run(`UPDATE observations SET recall_count = recall_count + 1 WHERE id = ${first}`)
  expect(states()).toHaveLength(2)
  temp.store.db.run(`UPDATE observations SET title = 'x' WHERE id = ${first}`)
  temp.store.db.run(`DELETE FROM observations WHERE id = ${second}`)
  expect(states()).toEqual([])
})

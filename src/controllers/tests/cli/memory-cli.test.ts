import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { USAGE, usageOf } from '../../install/args'
import { parseMemoryArgs, runMemoryCommand } from '../../cli/memory-cli'

let root: string
let dataDir: string
let lines: string[]
let asked: { method: string; path: string; body: unknown }[]
let answer: { status: number; body: unknown }
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kinfold-memory-cli-'))
  dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(dataDir, 'daemon.json'), JSON.stringify({ pid: process.pid, port: 1 }))
  writeFileSync(join(dataDir, 'daemon.token'), 'a'.repeat(64))
  lines = []
  asked = []
  answer = { status: 200, body: {} }
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const env = () => ({
  dataDir,
  cwd: '/work/repo',
  out: (line: string) => lines.push(line),
  fetch: (async (url: string, init: RequestInit) => {
    asked.push({ method: init.method ?? 'GET', path: new URL(url).pathname, body: init.body === undefined ? undefined : JSON.parse(init.body as string) })
    return Response.json(answer.body, { status: answer.status })
  }) as typeof fetch,
})
const run = (argv: string[]): Promise<number> => {
  const parsed = parseMemoryArgs(argv)
  if (parsed === null || !parsed.ok) throw new Error(parsed === null ? 'not a memory command' : parsed.error)
  return runMemoryCommand(env(), parsed.value)
}

test('remember and correct parse, with or without quotes, and a wrong one says how to use it', () => {
  expect(parseMemoryArgs(['project', 'remember'])).toBeNull()
  expect(parseMemoryArgs(['remember', 'Use tabs'])).toEqual({ ok: true, value: { command: 'remember', text: 'Use tabs', project: null } })
  expect(parseMemoryArgs(['remember', 'Use', 'tabs', '--project', 'org/repo'])).toEqual({ ok: true, value: { command: 'remember', text: 'Use tabs', project: 'org/repo' } })
  expect(parseMemoryArgs(['remember', '--project=org/repo', 'Use tabs'])).toEqual({ ok: true, value: { command: 'remember', text: 'Use tabs', project: 'org/repo' } })
  // One argument is taken as it is, so a text may talk about a flag.
  expect(parseMemoryArgs(['remember', 'Pass --yes to purge'])).toMatchObject({ ok: true, value: { text: 'Pass --yes to purge' } })
  expect(parseMemoryArgs(['correct', '12', 'Use spaces'])).toEqual({ ok: true, value: { command: 'correct', id: 12, text: 'Use spaces' } })
  expect(parseMemoryArgs(['correct', '#12', 'Use spaces'])).toMatchObject({ ok: true, value: { id: 12 } })
  expect(parseMemoryArgs(['correct', '--undo', '12'])).toEqual({ ok: true, value: { command: 'undo', id: 12 } })
  for (const argv of [['remember'], ['remember', ' '], ['remember', 'x', '--project'], ['remember', 'x', '--all'], ['remember', 'x'.repeat(4_001)], ['correct'], ['correct', '12'], ['correct', 'twelve', 'x'], ['correct', '0', 'x'], ['correct', '--undo'], ['correct', '--undo', '1', 'x']]) {
    expect({ argv: argv.map((arg) => arg.slice(0, 20)), ok: parseMemoryArgs(argv)?.ok }).toMatchObject({ ok: false })
  }
  expect(USAGE).toContain('remember|correct')
  expect(usageOf('remember')).toContain('--project <key>')
  expect(usageOf('correct')).toContain('--undo <id>')
})

test('remember sends the folder and says where the memory went and how to change it', async () => {
  answer = { status: 200, body: { id: 7, already: false, hidden: 0, projectKey: 'org/repo', projectName: 'repo' } }
  expect(await run(['remember', 'Use tabs'])).toBe(0)
  expect(asked).toEqual([{ method: 'POST', path: '/data/memories', body: { text: 'Use tabs', cwd: '/work/repo' } }])
  expect(lines).toEqual(['remembered as #7 in repo'])
  lines = []
  expect(await run(['remember', 'Use tabs', '--project', 'org/repo'])).toBe(0)
  expect(asked[1]!.body).toEqual({ text: 'Use tabs', project: 'org/repo' })
})

test('remember says when it was known already, and when a secret was replaced', async () => {
  answer = { status: 200, body: { id: 7, already: true, hidden: 0, projectKey: 'k', projectName: 'repo' } }
  await run(['remember', 'Use tabs'])
  expect(lines).toEqual(['already remembered as #7 in repo'])
  lines = []
  answer = { status: 200, body: { id: 8, already: false, hidden: 2, projectKey: 'k', projectName: 'repo' } }
  await run(['remember', 'Use tabs'])
  expect(lines).toEqual(['remembered as #8 in repo', '2 secrets in the text were hidden before it was saved'])
})

test('correct and undo name both memories', async () => {
  answer = { status: 200, body: { id: 9, replaced: 7, hidden: 1, projectKey: 'k' } }
  expect(await run(['correct', '7', 'Use spaces'])).toBe(0)
  expect(asked).toEqual([{ method: 'POST', path: '/data/memories/7/correct', body: { text: 'Use spaces' } }])
  expect(lines).toEqual(['#9 now replaces #7; take it back with: kinfold correct --undo 9', '1 secret in the text was hidden before it was saved'])
  lines = []
  answer = { status: 200, body: { removed: 9, restored: 7 } }
  expect(await run(['correct', '--undo', '9'])).toBe(0)
  expect(asked[1]).toEqual({ method: 'POST', path: '/data/memories/9/undo', body: {} })
  expect(lines).toEqual(['removed #9; agents are given #7 again'])
})

test('pin and unpin take one id and say how many pins the project has', async () => {
  expect(parseMemoryArgs(['pin', '#12'])).toEqual({ ok: true, value: { command: 'pin', id: 12 } })
  expect(parseMemoryArgs(['unpin', '12'])).toEqual({ ok: true, value: { command: 'unpin', id: 12 } })
  for (const argv of [['pin'], ['pin', 'x'], ['pin', '1', '2'], ['unpin'], ['unpin', '--all']]) expect(parseMemoryArgs(argv)).toMatchObject({ ok: false })
  expect(usageOf('pin')).toContain('pin        <id>')
  expect(usageOf('unpin')).toContain('unpin      <id>')
  const said = async (argv: string[], body: unknown): Promise<string[]> => {
    lines = []
    answer = { status: 200, body }
    expect(await run(argv)).toBe(0)
    return lines
  }
  const pinned = { id: 7, changed: true, pinned: 3, limit: 10, projectName: 'repo' }
  expect(await said(['pin', '7'], pinned)).toEqual(['pinned #7; agents in repo are given it first in every session (3 of 10 pins used)'])
  expect(asked[0]).toMatchObject({ method: 'POST', path: '/data/memories/7/pin' })
  expect(await said(['pin', '7'], { ...pinned, changed: false })).toEqual(['#7 is already pinned (3 of 10 pins used in repo)'])
  expect(await said(['unpin', '7'], { ...pinned, pinned: 2, replacedBy: null })).toEqual(['unpinned #7 (2 of 10 pins used in repo)'])
  expect(await said(['unpin', '7'], { ...pinned, pinned: 2, replacedBy: 9 })).toEqual(['unpinned #7 (2 of 10 pins used in repo)', 'an agent had replaced it with #9 meanwhile, so agents are given #9 now'])
  expect(await said(['unpin', '7'], { ...pinned, changed: false, replacedBy: null })).toEqual(['#7 is not pinned'])
})

test('a refusal is the daemon\'s reason and exit 1', async () => {
  answer = { status: 409, body: { error: 'run this on the hub: this device uses central memory' } }
  expect(await run(['remember', 'x'])).toBe(1)
  expect(lines.join('\n')).toContain('run this on the hub')
})

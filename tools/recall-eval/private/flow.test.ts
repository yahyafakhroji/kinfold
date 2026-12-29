import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeTerminal } from '../../../src/controllers/tests/install/prompt/fake-terminal'
import { createBackup } from '../../../src/resources/backup/create'
import { snapshotInto } from '../../../src/resources/backup/snapshot'
import type { Key, TerminalIO } from '../../../src/resources/install-plan/ports'
import { ObserverError, type ObserverPrompt } from '../../../src/resources/observer/types'
import { newDbKey } from '../../../src/resources/sqlite/keys'
import { encodeRecoveryCode } from '../../../src/resources/sqlite/recovery'
import { type FlowDeps, runPrivate } from './flow'
import { readRun } from './result'
import { PROJECT, testStore } from './test-store'

const KEY = newDbKey()
const SECRET_WORDS = ['parser', 'quotes', 'customer', 'private-project-name', PROJECT, 'secret-place']

let dir: string
let backup: string
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kinfold-flow-'))
  backup = join(dir, 'fresh.kfb')
  const store = testStore(join(dir, 'live'), KEY)
  store.remember('csv parser keeps quotes on export', 1)
  store.remember('customer list moved to its own table', 1)
  for (let n = 1; n <= 4; n += 1) store.ask(`does the csv parser keep quotes on export for customer ${n}?`, 10 + n, n)
  await createBackup({ dataDir: store.dataDir, dest: backup, snapshot: (path) => snapshotInto(store.db, path), version: '0.0.0', now: () => 1 })
  store.db.close()
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** The parser memory helps with every prompt here, the customer one with none. */
const judged = async ({ user }: ObserverPrompt) => ({ text: [...user.matchAll(/^(\d+)\. (.*)$/gm)].map(([, number, title]) => `${number}: ${title!.includes('parser') ? 'useful' : 'related'}`).join('\n'), model: 'm', usage: {} })

/** A person who reads each memory and thinks as the judge does, and stops after `marks`. */
function reader(marks = Infinity): TerminalIO {
  let shown = ''
  return {
    async *keys() {
      for (let made = 0; made < marks; made += 1) yield { name: 'char', char: /^ {2}\d+\. .*parser/.test(shown) ? 'u' : 'r' } as Key
    },
    write: (text) => {
      // Only the memory being asked about counts.
      shown = /^ {2}\d+\. /.test(text) ? text : shown + text
    },
    setRaw: () => {},
  }
}

interface Asked {
  codes: number
  judged: number
  out: string[]
}

function deps(keys: string, change: Partial<FlowDeps> = {}): { deps: FlowDeps; asked: Asked } {
  const asked: Asked = { codes: 0, judged: 0, out: [] }
  const run = change.runner?.run ?? judged
  return {
    asked,
    deps: {
      backup, folder: join(dir, 'result'), prompts: 200, model: 'sonnet', terminal: fakeTerminal([...keys]), openMeaning: async () => null,
      askCode: async () => { asked.codes += 1; return encodeRecoveryCode(KEY) }, confirm: async () => true, out: (line) => void asked.out.push(line),
      ...change,
      runner: { run: async (prompt) => { asked.judged += 1; return run(prompt) } },
    },
  }
}

const left = (): string[] => readdirSync(join(dir, 'result'))

test('a whole run ends in scores, with no prompt, memory, project or path in the output or the file, and no copy left', async () => {
  const before = readFileSync(backup)
  const { deps: d, asked } = deps('', { terminal: reader() })
  expect(await runPrivate(d)).toBe(0)
  const written = asked.out.join('\n') + readFileSync(join(dir, 'result', 'run.json'), 'utf8')
  expect(written).toContain('useful share')
  for (const word of SECRET_WORDS) expect(written).not.toContain(word)
  expect(left()).toEqual(['run.json'])
  expect(readFileSync(backup).equals(before)).toBe(true)

  const again = deps('')
  expect(await runPrivate(again.deps)).toBe(0)
  expect(again.asked).toMatchObject({ codes: 0, judged: 0 })
})

test('nothing is sent when the person says no', async () => {
  const { deps: d, asked } = deps('', { confirm: async () => false })
  expect(await runPrivate(d)).toBe(1)
  expect(asked.judged).toBe(0)
  expect(left()).toEqual(['run.json'])
})

test('a run stopped by a usage limit goes on where it was, without judging a prompt twice', async () => {
  let calls = 0
  const limited = deps('', { runner: { run: async (prompt) => {
    calls += 1
    if (calls > 2) throw new ObserverError('rate_limited', 'limit')
    return judged(prompt)
  } } })
  expect(await runPrivate(limited.deps)).toBe(1)
  const kept = Object.keys(readRun(join(dir, 'result', 'run.json'))!.marks)
  const more = deps('', { terminal: reader() })
  expect(await runPrivate(more.deps)).toBe(0)
  expect(kept.length + more.asked.judged).toBe(4)
})

test('a hand check that was stopped goes on with the marks already made', async () => {
  expect(await runPrivate(deps('', { terminal: reader(2) }).deps)).toBe(1)
  const kept = readRun(join(dir, 'result', 'run.json'))!.checks.filter((check) => check.mark !== undefined)
  expect(kept).toHaveLength(2)
  const second = deps('', { terminal: reader() })
  expect(await runPrivate(second.deps)).toBe(0)
  expect(second.asked.judged).toBe(0)
  expect(second.asked.out.join('\n')).toContain('Your turn: 6 memories')
  expect(readRun(join(dir, 'result', 'run.json'))!.checks).toEqual(expect.arrayContaining(kept))
})

test('one key for every mark gives no scores, and the next run offers to mark them again', async () => {
  const first = deps('u'.repeat(50))
  expect(await runPrivate(first.deps)).toBe(1)
  expect(first.asked.out.join('\n')).toContain('You pressed u for all 8')
  const path = join(dir, 'result', 'run.json')
  const saved = readFileSync(path, 'utf8')

  const questions: string[] = []
  const no = deps('', { confirm: async (question) => (questions.push(question), false) })
  expect(await runPrivate(no.deps)).toBe(1)
  expect(questions).toEqual(['Mark them again?'])
  expect(no.asked.codes).toBe(0)
  expect(readFileSync(path, 'utf8')).toBe(saved)

  const again = deps('', { terminal: reader() })
  expect(await runPrivate(again.deps)).toBe(0)
  expect(again.asked.judged).toBe(0)
})

test('marks made by another model are thrown away, the hand marks are kept', async () => {
  await runPrivate(deps('', { terminal: reader() }).deps)
  const other = deps('', { model: 'opus' })
  expect(await runPrivate(other.deps)).toBe(0)
  expect(other.asked.judged).toBe(4)
})

test('a wrong code, or a result folder of another backup, is refused and leaves no copy', async () => {
  await expect(runPrivate(deps('', { askCode: async () => encodeRecoveryCode(newDbKey()) }).deps)).rejects.toThrow('does not open this backup')
  expect(existsSync(join(dir, 'result', 'copy'))).toBe(false)
  await runPrivate(deps('', { terminal: reader() }).deps)
  const path = join(dir, 'result', 'run.json')
  await Bun.write(path, JSON.stringify({ ...readRun(path)!, backup: 'other' }))
  await expect(runPrivate(deps('').deps)).rejects.toThrow('another backup')
})

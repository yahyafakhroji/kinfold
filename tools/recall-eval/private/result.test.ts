import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Mark } from './judge'
import { type SavedRun, agreement, answersOf, pickChecks, privateReport, readRun, saveRun } from './result'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kinfold-result-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const MARKS: Mark[] = ['useful', 'related', 'unrelated', 'unrelated', 'useful', 'related', 'useful', 'related', 'unrelated']

/** Each prompt: memories 1 to 9 in the pool, 1 and 2 given, 1 of them useful; every fourth prompt has an empty pool. */
function run(prompts = 60): SavedRun {
  const list = Array.from({ length: prompts }, (_, index) => {
    const empty = index % 4 === 3
    return { id: index + 1, at: Date.parse('2026-11-01') + index, short: index % 2 === 0, half: index % 2 === 0 ? 'tuning' as const : 'held back' as const, previousId: null,
      agent: 'claude-code', given: empty ? [] : [1, 2], fresh: empty ? [] : [2], pool: empty ? [] : [1, 2, 3, 4, 5, 6, 7, 8, 9], secretGiven: 0, tokens: empty ? 0 : 50 }
  })
  return { format: 1, backup: 'abc', seed: 's', meaning: 'model', leftOut: { secret: 1, empty: 2, nothingStored: 3 }, prompts: list, judge: { id: 'judge', model: 'sonnet' },
    marks: Object.fromEntries(list.filter((prompt) => prompt.pool.length > 0).map((prompt) => [prompt.id, MARKS])), checks: [] }
}

const checked = (base: SavedRun, mark: (judged: Mark) => Mark): SavedRun =>
  ({ ...base, checks: pickChecks(base, 40).map((check) => ({ ...check, mark: mark(base.marks[check.prompt]![check.memory - 1]!) })) })

test('a run is read back as it was saved, in a file only its owner can read', () => {
  const path = join(dir, 'run.json')
  expect(readRun(path)).toBeNull()
  saveRun(path, run())
  expect(readRun(path)).toEqual(run())
  if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
  expect(readFileSync(path, 'utf8')).toContain('"backup"')
})

test('answers count a prompt with nothing in its pool as needing nothing, and leave out one not judged', () => {
  const base = run(4)
  const answers = answersOf(base)
  expect(answers[0]).toMatchObject({ kind: 'short', useful: ['1', '5', '7'], given: ['1', '2'] })
  expect(answers[3]).toMatchObject({ kind: 'longer', useful: [], given: [] })
  const { 1: _, ...marks } = base.marks
  expect(answersOf({ ...base, marks })).toHaveLength(3)
})

test('the hand check takes 40 prompts, at most five memories each, of every mark, and is the same each time', () => {
  const checks = pickChecks(run(), 40)
  expect(new Set(checks.map((check) => check.prompt)).size).toBe(40)
  const first = checks.filter((check) => check.prompt === checks[0]!.prompt)
  expect(first).toHaveLength(5)
  expect(new Set(first.map((check) => MARKS[check.memory - 1])).size).toBe(3)
  expect(pickChecks(run(), 40)).toEqual(checks)
})

test('agreement is on useful or not: related against unrelated is no disagreement', () => {
  expect(agreement(checked(run(), (mark) => (mark === 'related' ? 'unrelated' : mark)))).toMatchObject({ checked: 200, of: 200, agreed: 200, share: 1 })
  const strict = agreement(checked(run(), () => 'unrelated'))
  expect(strict.share).toBeCloseTo(0.6)
  expect(strict).toMatchObject({ judgeUseful: { agreed: 0, of: 80 }, judgeNot: { agreed: 120, of: 120 } })
})

test('no score is shown before the hand check is done, or when it agrees on less than 80%', () => {
  const waiting = privateReport({ ...run(), checks: pickChecks(run(), 40) })
  expect(waiting.ready).toBe(false)
  const poor = privateReport(checked(run(), () => 'unrelated'))
  expect(poor.ready).toBe(false)
  expect(poor.text).toContain('60')
  for (const text of [waiting.text, poor.text]) expect(text).not.toContain('found share')
})

test('the report gives the three shares, short prompts by themselves, both halves, and matched and new lines apart', () => {
  const { ready, text } = privateReport(checked(run(), (mark) => mark))
  expect(ready).toBe(true)
  expect(text).toContain('useful share')
  expect(text).toContain('short')
  expect(text).toContain('held back')
  expect(text).toMatch(/matched to the prompt: 45 of 45/)
  expect(text).toMatch(/new since the session started: 0 of 45/)
})

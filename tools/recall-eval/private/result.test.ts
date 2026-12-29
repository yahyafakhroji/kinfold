import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Mark } from './judge'
import { type SavedRun, CHECKED_MEMORIES, agreement, answersOf, oneKeyFor, pickChecks, privateReport, readRun, saveRun, withFewerChecks } from './result'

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
  ({ ...base, checks: pickChecks(base).map((check) => ({ ...check, mark: mark(base.marks[check.prompt]![check.memory - 1]!) })) })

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

const countOf = (base: SavedRun, checks: SavedRun['checks'], mark: Mark): number =>
  checks.filter((check) => base.marks[check.prompt]![base.prompts.find((prompt) => prompt.id === check.prompt)!.pool.indexOf(check.memory)] === mark).length

test('the hand check takes 41 memories from 41 prompts, of every mark in a fixed mix, and is the same each time', () => {
  const checks = pickChecks(run())
  expect(CHECKED_MEMORIES).toBe(41)
  expect(checks).toHaveLength(41)
  expect(new Set(checks.map((check) => check.prompt)).size).toBe(41)
  expect((['useful', 'related', 'unrelated'] as const).map((mark) => countOf(run(), checks, mark))).toEqual([17, 16, 8])
  expect(pickChecks(run())).toEqual(checks)
  expect(pickChecks({ ...run(), seed: 'other' })).not.toEqual(checks)
})

test('the order of the hand check does not follow what the judge said', () => {
  const base = run()
  const starts = Array.from({ length: 30 }, (_, seed) => {
    const checks = pickChecks({ ...base, seed: String(seed) })
    return checks.slice(0, 5).map((check) => MARKS[check.memory - 1]).join()
  })
  expect(new Set(starts).size).toBeGreaterThan(10)
})

test('with fewer prompts the hand check spreads evenly over them, and never takes a memory twice', () => {
  const checks = pickChecks(run(12))
  const perPrompt = new Map<number, number>()
  for (const { prompt } of checks) perPrompt.set(prompt, (perPrompt.get(prompt) ?? 0) + 1)
  expect(checks).toHaveLength(41)
  expect(perPrompt.size).toBe(9)
  expect(Math.max(...perPrompt.values()) - Math.min(...perPrompt.values())).toBeLessThanOrEqual(1)
  expect(new Set(checks.map((check) => `${check.prompt}:${check.memory}`)).size).toBe(41)
  expect(pickChecks(run(4))).toHaveLength(27)
})

test('when the judge called few memories useful, all of them are checked and the rest come from the others', () => {
  const base = run()
  const rare: Mark[] = ['related', 'related', 'unrelated', 'unrelated', 'related', 'related', 'related', 'related', 'unrelated']
  const marks = Object.fromEntries(Object.keys(base.marks).map((id, index) => [id, index < 3 ? MARKS : rare]))
  const checks = pickChecks({ ...base, marks })
  expect(checks).toHaveLength(41)
  expect(countOf({ ...base, marks }, checks, 'useful')).toBe(9)
})

/** A list as the first version of this tool saved it: 200 memories, five for each of 40 prompts, some marked. */
function earlier(marked: number, mark: (index: number) => Mark = () => 'useful'): SavedRun {
  const base = run()
  const checks = base.prompts.filter((prompt) => prompt.pool.length > 0).slice(0, 40).flatMap((prompt) => [1, 2, 3, 4, 5].map((memory) => ({ prompt: prompt.id, memory })))
  return { ...base, checks: checks.map((check, index) => (index < marked ? { ...check, mark: mark(index) } : check)) }
}

test('a list of 200 from an earlier run keeps every mark made and asks for 41 at most', () => {
  expect(withFewerChecks(earlier(99)).checks).toEqual(earlier(99).checks.slice(0, 99))
  expect(withFewerChecks(earlier(7)).checks).toEqual(earlier(7).checks.slice(0, 41))
  expect(withFewerChecks(earlier(200))).toEqual(earlier(200))
  // Nothing marked: the list is picked anew.
  expect(withFewerChecks(earlier(0)).checks).toEqual([])
  const current = { ...run(), checks: pickChecks(run()) }
  expect(withFewerChecks(current)).toEqual(current)
})

test('a finished earlier run of 200 marks still gives its scores', () => {
  const base = earlier(200, (index) => MARKS[index % 5]!)
  expect(agreement(base)).toMatchObject({ checked: 200, of: 200, agreed: 200 })
  expect(privateReport(base).ready).toBe(true)
})

test('marks all made with one key are named and never confirm the judge, even one who said the same', () => {
  const base = run()
  const allUseful = { ...base, marks: Object.fromEntries(Object.entries(base.marks).map(([id, marks]) => [id, marks.map((): Mark => 'useful')])) }
  const same = checked(allUseful, () => 'useful')
  expect(agreement(same).share).toBe(1)
  expect(oneKeyFor(same)).toBe('useful')
  const { ready, text } = privateReport(same)
  expect(ready).toBe(false)
  expect(text).toContain('You pressed u for all 41')
  expect(text).toContain('cannot confirm the judge')
  expect(text).not.toContain('found share')
  expect(oneKeyFor(checked(base, (mark) => mark))).toBeNull()
  expect(oneKeyFor(base)).toBeNull()
})

test('agreement is on useful or not: related against unrelated is no disagreement', () => {
  expect(agreement(checked(run(), (mark) => (mark === 'related' ? 'unrelated' : mark)))).toMatchObject({ checked: 41, of: 41, agreed: 41, share: 1 })
  const strict = agreement(checked(run(), () => 'unrelated'))
  expect(strict.share).toBeCloseTo(24 / 41)
  expect(strict).toMatchObject({ judgeUseful: { agreed: 0, of: 17 }, judgeNot: { agreed: 24, of: 24 } })
})

test('no score is shown before the hand check is done, or when it agrees on less than 80%', () => {
  const waiting = privateReport({ ...run(), checks: pickChecks(run()) })
  expect(waiting.ready).toBe(false)
  const poor = privateReport(checked(run(), (mark) => (mark === 'useful' ? 'related' : 'unrelated')))
  expect(poor.ready).toBe(false)
  expect(poor.text).toContain('24 of 41 (59%)')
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

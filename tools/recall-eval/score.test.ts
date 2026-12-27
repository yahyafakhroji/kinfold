import { expect, test } from 'bun:test'
import { type Answer, compareScores, report, scoreAnswers, storedScores } from './score'

const answer = (id: string, useful: string[], given: string[], kind = 'same words', tokens = 100): Answer => ({ id, kind, useful, given, tokens })

/** Worked out by hand: 4 lines given, 2 of them useful; 3 useful memories, 2 given; 2 prompts with nothing useful, 1 left alone. */
const ANSWERS: readonly Answer[] = [
  answer('a', ['1', '2'], ['1', '9']),
  answer('b', ['3'], ['3']),
  answer('c', [], ['7'], 'nothing useful', 60),
  answer('d', [], [], 'nothing useful', 0),
]

test('the three shares match an example worked out by hand', () => {
  const scores = scoreAnswers(ANSWERS)
  expect(scores.useful).toMatchObject({ hits: 2, of: 4, share: 0.5 })
  expect(scores.found).toMatchObject({ hits: 2, of: 3 })
  expect(scores.quiet).toMatchObject({ hits: 1, of: 2, share: 0.5 })
  expect(scores.tokensPerUsefulLine).toBe(130)
})

test('a share with nothing to count is null, not zero or perfect', () => {
  const scores = scoreAnswers([answer('d', [], [], 'nothing useful', 0)])
  expect(scores.useful.share).toBeNull()
  expect(scores.found.share).toBeNull()
  expect(scores.quiet.share).toBe(1)
  expect(scores.tokensPerUsefulLine).toBeNull()
})

test('a line given twice for one prompt counts once', () => {
  expect(scoreAnswers([answer('a', ['1'], ['1', '1'])]).useful).toMatchObject({ hits: 1, of: 1 })
})

test('the range covers the share, stays within 0 and 1, and narrows with more prompts', () => {
  const few = scoreAnswers(ANSWERS).useful
  const many = scoreAnswers(Array.from({ length: 50 }, () => ANSWERS).flat()).useful
  expect(few.low!).toBeGreaterThanOrEqual(0)
  expect(few.high!).toBeLessThanOrEqual(1)
  expect(few.low!).toBeLessThan(0.5)
  expect(many.high! - many.low!).toBeLessThan(few.high! - few.low!)
  // 50 of 100 quiet prompts: the Wilson interval is 0.404 to 0.596.
  const quiet = scoreAnswers(Array.from({ length: 50 }, () => ANSWERS).flat()).quiet
  expect(quiet.low!).toBeCloseTo(0.404, 3)
  expect(quiet.high!).toBeCloseTo(0.596, 3)
})

test('each kind of prompt is scored by itself', () => {
  const scores = scoreAnswers(ANSWERS)
  expect(Object.keys(scores.byKind)).toEqual(['same words', 'nothing useful'])
  expect(scores.byKind['same words']!.useful).toEqual({ hits: 2, of: 3 })
  expect(scores.byKind['nothing useful']!.quiet).toEqual({ hits: 1, of: 2 })
})

test('any share below the stored one fails and is named; equal or better passes', () => {
  const stored = storedScores(scoreAnswers(ANSWERS), 'set-1')
  expect(compareScores(stored, stored)).toEqual({ ok: true, changed: false, lines: [] })

  const worse = compareScores(stored, storedScores(scoreAnswers([answer('a', ['1', '2'], ['9']), ...ANSWERS.slice(1)]), 'set-1'))
  expect(worse.ok).toBe(false)
  expect(worse.lines.join('\n')).toContain('useful share fell from 50.0% (2 of 4) to 33.3% (1 of 3)')
  expect(worse.lines.join('\n')).toContain('found share fell')

  const better = compareScores(stored, storedScores(scoreAnswers([...ANSWERS.slice(0, 2), answer('c', [], [], 'nothing useful', 0), ANSWERS[3]!]), 'set-1'))
  expect(better.ok).toBe(true)
  expect(better.changed).toBe(true)
  expect(better.lines.join('\n')).toContain('quiet share rose')
})

test('a gain in one share does not hide a fall in another', () => {
  const stored = storedScores(scoreAnswers(ANSWERS), 'set-1')
  // Giving nothing at all is perfectly quiet and finds nothing.
  const silent = compareScores(stored, storedScores(scoreAnswers(ANSWERS.map((a) => ({ ...a, given: [] }))), 'set-1'))
  expect(silent.ok).toBe(false)
  expect(silent.lines.join('\n')).toContain('useful share fell from 50.0% (2 of 4) to none given')
})

test('scores from another version of the set are never compared', () => {
  const scores = scoreAnswers(ANSWERS)
  const result = compareScores(storedScores(scores, 'set-1'), storedScores(scores, 'set-2'))
  expect(result.ok).toBe(false)
  expect(result.lines.join('\n')).toContain('--write')
})

test('the report names each share with its counts and range', () => {
  const text = report(scoreAnswers(ANSWERS))
  expect(text).toContain('useful share')
  expect(text).toContain('2 of 4')
  expect(text).toContain('50.0%')
  expect(text).toContain('nothing useful')
})

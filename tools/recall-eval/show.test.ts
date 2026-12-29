import { expect, test } from 'bun:test'
import { parseSet } from './dataset'
import type { Answer } from './score'
import { showAnswers } from './show'

const set = parseSet(
  JSON.stringify({ ref: '1', at: '2026-11-15', title: 'The hub port', narrative: 'N' }),
  [{ id: 'a', prompt: 'which port?' }, { id: 'b', prompt: 'a prompt nobody tunes on', aside: true }].map((prompt) => JSON.stringify({ kind: 'same words', useful: ['1'], ...prompt })).join('\n'),
)
const answer = (id: string, given: string[]): Answer => ({ id, kind: 'same words', useful: ['1'], given, tokens: 0 })

test('what a prompt was given and missed is shown, and a kept aside prompt is only counted', () => {
  const text = showAnswers(set, [answer('a', []), answer('b', ['1'])])
  expect(text).toContain('a: which port?\n    missed 1 The hub port')
  expect(text).not.toContain('nobody tunes on')
  expect(text).toContain('1 kept aside prompt is not shown')
})

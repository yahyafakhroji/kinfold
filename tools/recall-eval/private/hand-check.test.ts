import { expect, test } from 'bun:test'
import { fakeTerminal } from '../../../src/controllers/tests/install/prompt/fake-terminal'
import { type CheckItem, handCheck } from './hand-check'
import type { Mark } from './judge'

const ESC = String.fromCharCode(27)
const ITEMS: CheckItem[] = [
  { prompt: `first prompt${ESC}[2J`, previous: 'earlier one', memories: [{ title: 'title one', narrative: 'body one' }, { title: 'title two', narrative: 'body two' }] },
  { prompt: 'second prompt', previous: null, memories: [{ title: 'title three', narrative: 'body three' }] },
]

test('each memory takes one key, any other key is ignored, and each mark is saved at once', async () => {
  const term = fakeTerminal([...'uxrn'])
  const saved: unknown[] = []
  expect(await handCheck(term, ITEMS, (item, memory, mark) => void saved.push([item, memory, mark]))).toBe(true)
  expect(saved).toEqual([[0, 0, 'useful'], [0, 1, 'related'], [1, 0, 'unrelated']])
})

test('q stops and keeps the marks made so far', async () => {
  const saved: unknown[] = []
  expect(await handCheck(fakeTerminal([...'uq']), ITEMS, (...mark) => void saved.push(mark))).toBe(false)
  expect(saved).toHaveLength(1)
})

const MANY: CheckItem[] = Array.from({ length: 14 }, (_, index) => ({ prompt: `prompt ${index}`, previous: null, memories: [{ title: `title ${index}`, narrative: 'body' }] }))

async function mark(keys: string, already: readonly Mark[] = []): Promise<{ ended: boolean; saved: Mark[]; output: string }> {
  const term = fakeTerminal([...keys])
  const saved: Mark[] = []
  const ended = await handCheck(term, MANY, (_item, _memory, made) => void saved.push(made), already)
  return { ended, saved, output: term.output() }
}

test('ten marks with one key bring an offer to stop, which that key does not answer', async () => {
  const stopped = await mark('u'.repeat(13) + 'q')
  expect(stopped.ended).toBe(false)
  expect(stopped.saved).toHaveLength(10)
  expect(stopped.output).toContain('You pressed u for all 10')
  expect(stopped.output).toContain('cannot confirm the judge')
})

test('g goes on after the offer, and it is made once', async () => {
  const { ended, saved, output } = await mark(`${'n'.repeat(10)}g${'n'.repeat(4)}`)
  expect(ended).toBe(true)
  expect(saved).toHaveLength(14)
  expect(output.split('You pressed n').length - 1).toBe(1)
})

test('marks with more than one key bring no offer, and marks from before the stop count', async () => {
  expect((await mark(`${'u'.repeat(9)}r${'u'.repeat(4)}`)).output).not.toContain('You pressed')
  expect((await mark('uu', Array.from({ length: 8 }, () => 'useful'))).output).toContain('You pressed u for all 10')
  expect((await mark('uu', ['related', ...Array.from({ length: 9 }, () => 'useful' as const)])).output).not.toContain('You pressed')
})

test('text from a prompt cannot move the cursor or clear the screen', async () => {
  const term = fakeTerminal([...'uun'])
  await handCheck(term, ITEMS, () => {})
  expect(term.output()).toContain('first prompt')
  expect(term.output()).not.toContain(`first prompt${ESC}`)
})

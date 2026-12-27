import { expect, test } from 'bun:test'
import { fakeTerminal } from '../../../src/controllers/tests/install/prompt/fake-terminal'
import { type CheckItem, handCheck } from './hand-check'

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

test('text from a prompt cannot move the cursor or clear the screen', async () => {
  const term = fakeTerminal([...'uun'])
  await handCheck(term, ITEMS, () => {})
  expect(term.output()).toContain('first prompt')
  expect(term.output()).not.toContain(`first prompt${ESC}`)
})

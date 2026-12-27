import { expect, test } from 'bun:test'
import { loadPublicSet, parseSet, setId } from './dataset'

const MEMORY = JSON.stringify({ ref: '1.0', at: '2026-11-15', title: 'T', narrative: 'N' })
const LATER = JSON.stringify({ ref: '2.0', at: '2026-11-16', title: 'T2', narrative: 'N2', replaces: '1.0' })
const PROMPT = JSON.stringify({ id: 'p-1', kind: 'same words', prompt: 'what is T?', useful: ['2.0'] })

test('the public set has the memories and prompts the page describes', () => {
  const set = loadPublicSet()
  expect(set.memories.length).toBeGreaterThanOrEqual(300)
  expect(set.prompts).toHaveLength(120)
  expect(set.prompts.filter((prompt) => prompt.useful.length === 0)).toHaveLength(30)
  expect([...new Set(set.prompts.map((prompt) => prompt.kind))]).toEqual(['same words', 'other words', 'file name', 'error message', 'replaced fact', 'nothing useful'])
})

test('a label that names no memory, or one that a later memory replaced, is refused', () => {
  expect(() => parseSet(MEMORY, PROMPT)).toThrow('p-1 names 2.0')
  expect(() => parseSet(`${MEMORY}\n${LATER}`, PROMPT.replace('2.0', '1.0'))).toThrow('replaced')
  expect(parseSet(`${MEMORY}\n${LATER}`, PROMPT).memories).toHaveLength(2)
})

test('a repeated ref or id, a missing field, and a replacement older than what it replaces are refused', () => {
  expect(() => parseSet(`${MEMORY}\n${MEMORY}`, '')).toThrow('1.0 is there twice')
  expect(() => parseSet(`${MEMORY}\n${LATER}`, `${PROMPT}\n${PROMPT}`)).toThrow('p-1 is there twice')
  expect(() => parseSet(JSON.stringify({ ref: '1.0', at: '2026-11-15', title: 'T' }), '')).toThrow('memories line 1')
  expect(() => parseSet(`${MEMORY}\n${LATER.replace('2026-11-16', '2026-11-14')}`, '')).toThrow('older')
})

test('the set id changes when a memory or a label changes', () => {
  const set = parseSet(`${MEMORY}\n${LATER}`, PROMPT)
  expect(setId(set)).toBe(setId(parseSet(`${MEMORY}\n${LATER}\n`, PROMPT)))
  expect(setId(set)).not.toBe(setId(parseSet(`${MEMORY}\n${LATER}`, PROMPT.replace('"2.0"', ''))))
})

import { expect, test } from 'bun:test'
import { MAX_NAMES, codeNames, namesInWord } from '../../code-state/names'

test('finds functions, constants, flags and types, without the dashes of a flag', () => {
  expect(codeNames(['recallPrompt reads MAX_ROWS with --observer-mode, a BuiltPack and context_packs']))
    .toEqual(['recallPrompt', 'MAX_ROWS', 'observer-mode', 'BuiltPack', 'context_packs'])
})

test('leaves plain words, paths, file names and short names alone', () => {
  expect(codeNames(['The daemon reads src/recallPrompt/index and recallPrompt.ts on macOS over HTTP, see PR #12, one-off']))
    .toEqual([])
})

test('names each thing once and stops at a limit', () => {
  expect(codeNames(['recallPrompt', 'recallPrompt'])).toEqual(['recallPrompt'])
  expect(codeNames([Array.from({ length: 80 }, (_, i) => `someName${'x'.repeat(i + 1)}`).join(' ')])).toHaveLength(MAX_NAMES)
})

test('a long run of letters stays fast', () => {
  const startedAt = performance.now()
  codeNames(['a'.repeat(200_000), 'a_'.repeat(100_000), 'A_'.repeat(100_000), '--a-'.repeat(50_000)])
  expect(performance.now() - startedAt).toBeLessThan(500)
})

test('a word stands for the names in it, whole and between its $ and -', () => {
  expect(namesInWord('keepRow')).toEqual(['keepRow'])
  expect(namesInWord('dry-run')).toContain('dry-run')
  expect(namesInWord('$MAX_ROWS')).toContain('MAX_ROWS')
  expect(namesInWord('rowsLeft--')).toContain('rowsLeft')
  expect(namesInWord('dry-run-')).toContain('dry-run')
  expect(namesInWord('rowCount-1')).toContain('rowCount')
})

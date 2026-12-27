import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testModelDir } from '../../src/resources/tests/vectors/local-test-support'
import { loadPublicSet, parseSet } from './dataset'
import { VEC0_FILE, runEval, startMeaning } from './run'
import { scoreAnswers } from './score'

let dataDir: string
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'kinfold-recall-eval-'))
})
afterEach(() => rmSync(dataDir, { recursive: true, force: true }))

const memory = (ref: string, at: string, title: string, replaces?: string): string => JSON.stringify({ ref, at, title, narrative: title, ...(replaces === undefined ? {} : { replaces }) })
const prompt = (id: string, text: string, useful: string[]): string => JSON.stringify({ id, kind: 'same words', prompt: text, useful })

const SMALL = parseSet(
  [memory('1', '2026-11-15', 'CSV parser drops quotes on export'), memory('2', '2026-11-16', 'CSV parser keeps quotes on export since the rewrite', '1'), memory('3', '2026-11-17', 'Deploy notes for the staging hub')].join('\n'),
  [prompt('a', 'does the csv parser keep quotes on export?', ['2']), prompt('b', 'write a haiku', [])].join('\n'),
)

test('each prompt gets what the real ranking gives, and a replaced memory never comes back', async () => {
  const run = await runEval(SMALL, { dataDir, meaning: null })
  expect(run.answers.map((answer) => answer.given)).toEqual([['2'], []])
  expect(run.answers[0]!.tokens).toBeGreaterThan(0)
  expect(run.ms).toHaveLength(2)
})

test('the gate decides what is given, so a looser one changes the scores', async () => {
  const run = await runEval(SMALL, { dataDir, meaning: null, gate: () => false })
  expect(run.answers.map((answer) => answer.given)).toEqual([[], []])
})

test('a meaning search that fails stops the run instead of scoring words alone', async () => {
  const broken = { embedder: { model: 'm', dims: 2, embed: async () => { throw new Error('no model') } }, vec0: VEC0_FILE, close: async () => {} }
  await expect(runEval(SMALL, { dataDir, meaning: broken })).rejects.toThrow()
})

const ready = testModelDir() !== null && existsSync(VEC0_FILE)

test.skipIf(!ready)('with the real model two runs give the same answers, and leaving meaning out changes the scores', async () => {
  // A slice, so three runs stay short on a slow runner; CI's own step runs the whole set.
  const whole = loadPublicSet()
  const prompts = whole.prompts.filter((_, index) => index % 6 === 0)
  const wanted = new Set(prompts.flatMap((prompt) => prompt.useful))
  const set = { memories: whole.memories.filter((memory, index) => memory.replaces === undefined && (wanted.has(memory.ref) || index % 6 === 0)), prompts }
  const meaning = await startMeaning()
  try {
    const first = await runEval(set, { dataDir: join(dataDir, '1'), meaning })
    const second = await runEval(set, { dataDir: join(dataDir, '2'), meaning })
    const words = await runEval(set, { dataDir: join(dataDir, '3'), meaning: null })
    expect(second.answers).toEqual(first.answers)
    expect(scoreAnswers(words.answers).useful).not.toEqual(scoreAnswers(first.answers).useful)
  } finally {
    await meaning.close()
  }
}, 120_000)

// Measures whether the right memories come back, on the public test set in
// tools/recall-eval/. It opens a throwaway store and never the user's own.
//   bun tools/recall-eval.ts            the scores
//   bun tools/recall-eval.ts --show     and, per prompt, what was given and missed
//   bun tools/recall-eval.ts --check    fails when a share fell below scores.json (CI)
//   bun tools/recall-eval.ts --write    stores the scores in scores.json
//   bun tools/recall-eval.ts --words    without the embedding model

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DB_KEYSTORE_ENV } from '../src/resources/sqlite/keys'
import { SQLITE3MC_LIB_ENV } from '../src/resources/sqlite/library'
import { testLibraryPath } from '../src/resources/tests/sqlite/test-support'
import { type EvalSet, loadPublicSet, setId } from './recall-eval/dataset'
import { type EvalRun, runEval, startMeaning } from './recall-eval/run'
import { type Answer, type StoredScores, compareScores, report, scoreAnswers, storedScores } from './recall-eval/score'

const SCORES_FILE = join(import.meta.dir, 'recall-eval', 'scores.json')
const FLAGS = ['--show', '--check', '--write', '--words'] as const
type Flag = (typeof FLAGS)[number]

function parseFlags(args: readonly string[]): ReadonlySet<Flag> {
  const unknown = args.find((arg) => !(FLAGS as readonly string[]).includes(arg))
  if (unknown !== undefined) throw new Error(`unknown option ${unknown}; use ${FLAGS.join(', ')}`)
  const flags = new Set(args as Flag[])
  if (flags.has('--words') && (flags.has('--check') || flags.has('--write'))) throw new Error('--words cannot be used with --check or --write: the stored scores are of words and meaning')
  if (flags.has('--check') && flags.has('--write')) throw new Error('use --check or --write, not both')
  return flags
}

async function measure(set: EvalSet, words: boolean): Promise<EvalRun> {
  // The store library is read from the environment only under NODE_ENV=test, and the key store is off, so no Keychain is read.
  process.env.NODE_ENV = 'test'
  process.env[SQLITE3MC_LIB_ENV] = testLibraryPath()
  process.env[DB_KEYSTORE_ENV] = 'none'
  const dataDir = mkdtempSync(join(tmpdir(), 'kinfold-recall-eval-'))
  const meaning = words ? null : await startMeaning()
  try {
    return await runEval(set, { dataDir, meaning })
  } finally {
    await meaning?.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

function describe(set: EvalSet, answers: readonly Answer[]): string {
  const titles = new Map(set.memories.map((memory) => [memory.ref, memory.title]))
  const texts = new Map(set.prompts.map((prompt) => [prompt.id, prompt.prompt]))
  const line = (mark: string, ref: string): string => `    ${mark} ${ref} ${titles.get(ref)}`
  return answers.map((answer) => [
    `${answer.id}: ${texts.get(answer.id)}`,
    ...answer.given.map((ref) => line(answer.useful.includes(ref) ? 'useful' : 'other ', ref)),
    ...answer.useful.filter((ref) => !answer.given.includes(ref)).map((ref) => line('missed', ref)),
  ].join('\n')).join('\n')
}

async function main(args: readonly string[]): Promise<number> {
  const flags = parseFlags(args)
  const set = loadPublicSet()
  const { answers, ms } = await measure(set, flags.has('--words'))
  const scores = scoreAnswers(answers)
  if (flags.has('--show')) console.log(`${describe(set, answers)}\n`)
  console.log(`${set.memories.length} memories, ${report(scores)}`)
  const sorted = [...ms].sort((a, b) => a - b)
  console.log(`time per prompt: median ${sorted[Math.floor(sorted.length / 2)]!.toFixed(0)} ms, longest ${sorted.at(-1)!.toFixed(0)} ms`)

  const now = storedScores(scores, setId(set))
  if (flags.has('--write')) {
    writeFileSync(SCORES_FILE, `${JSON.stringify(now, null, 2)}\n`)
    console.log(`wrote ${SCORES_FILE}`)
  }
  if (!flags.has('--check')) return 0
  const result = compareScores(JSON.parse(readFileSync(SCORES_FILE, 'utf8')) as StoredScores, now)
  for (const line of result.lines) console.log(line)
  if (!result.ok) console.error('Recall got worse. If the trade is worth it, run bun tools/recall-eval.ts --write, commit scores.json and say why in the pull request.')
  else console.log(result.changed ? 'Recall got better. Run bun tools/recall-eval.ts --write and commit scores.json, so a later drop is seen.' : 'Same as the stored scores.')
  return result.ok ? 0 : 1
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))

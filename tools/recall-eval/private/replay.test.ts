import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Embedder } from '../../../src/resources/vectors/embedder'
import { VEC0_FILE } from '../run'
import { replay } from './replay'
import { pickPrompts } from './sample'
import { type TestStore, testStore } from './test-store'

let dir: string
let store: TestStore
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kinfold-replay-'))
  store = testStore(join(dir, 'source'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const FAKE_KEY = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_')

/** Picks from the store, closes it as one file and replays a copy of it. */
async function run(meaning: Parameters<typeof replay>[0]['meaning'] = null) {
  const picked = pickPrompts(store.db, { count: 50, seed: 's' }).prompts
  store.db.query('PRAGMA wal_checkpoint(TRUNCATE)').get()
  store.db.query('PRAGMA journal_mode = DELETE').get()
  store.db.close()
  const before = readFileSync(store.path)
  const replayed = await replay({ source: store.path, key: null, workDir: join(dir, 'work'), picked, meaning, seed: 's' })
  expect(readFileSync(store.path).equals(before)).toBe(true)
  return new Map(replayed.map((prompt) => [prompt.id, prompt]))
}

test('each prompt sees only what was there when it was asked, and the copy it came from is unchanged', async () => {
  const old = store.remember('csv parser keeps quotes on export', 1)
  const first = store.ask('does the csv parser keep quotes on export?', 5, 1)
  const newer = store.remember('csv parser drops quotes on export', 10)
  store.replace(newer, old, 10)
  const second = store.ask('and does the csv parser keep quotes on export now?', 15, 2)
  const answers = await run()
  expect(answers.get(first)).toMatchObject({ given: [old], pool: [old], fresh: [] })
  expect(answers.get(second)).toMatchObject({ given: [newer], pool: [newer] })
})

test('the pool holds near misses Kinfold did not give, and says nothing of which it gave', async () => {
  const match = store.remember('csv parser keeps quotes on export', 1)
  const miss = store.remember('parser speed on a laptop', 1)
  const asked = store.ask('does the csv parser keep quotes on export for the weekly customer report?', 5, 1)
  const answer = (await run()).get(asked)!
  expect(answer.given).toEqual([match])
  expect([...answer.pool].sort()).toEqual([match, miss])
})

test('new memory given since the session started is kept apart from matched lines', async () => {
  const unrelated = store.remember('deploy notes for staging', 4)
  const asked = store.ask('does the csv parser keep quotes on export?', 5, 1)
  expect((await run()).get(asked)).toMatchObject({ given: [unrelated], fresh: [unrelated], pool: [unrelated] })
})

test('what the session already had, and what it wrote itself, is not counted as missed', async () => {
  store.give([store.remember('csv parser keeps quotes on export', 1)], 2, 'session_start')
  store.remember('csv parser export quotes checked', 3, { sessionId: store.asking })
  const asked = store.ask('does the csv parser keep quotes on export?', 5, 1)
  expect((await run()).get(asked)).toMatchObject({ given: [], pool: [] })
})

test('a memory that looks like it holds a secret never reaches the pool, and is counted when it was given', async () => {
  store.remember('csv parser keeps quotes on export', 1, { narrative: `with ${FAKE_KEY}` })
  const asked = store.ask('does the csv parser keep quotes on export?', 5, 1)
  expect((await run()).get(asked)).toMatchObject({ given: [], pool: [], secretGiven: 1 })
})

/** Two directions: words about cars, and everything else. */
const byTopic: Embedder = {
  model: 'topic', dims: 2, embed: async (texts: readonly string[]) => texts.map((text) => new Float32Array(/car|vehicle/i.test(text) ? [1, 0] : [0, 1])),
} as unknown as Embedder

test.skipIf(!existsSync(VEC0_FILE))('memories close in meaning are found with no word in common, and missing vectors are made first', async () => {
  const car = store.remember('car rental prices moved to a table', 1)
  store.give([store.remember('car deposits are held for a week', 1)], 2, 'session_start')
  const asked = store.ask('where do we keep what a vehicle costs per day?', 5, 1)
  const answer = (await run({ embedder: byTopic, vec0: VEC0_FILE, close: async () => {} })).get(asked)!
  expect(answer.given).toEqual([car])
  // The other one the session already had, so it is not a miss.
  expect(answer.pool).toEqual([car])
})

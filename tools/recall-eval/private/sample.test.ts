import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pickPrompts } from './sample'
import { type TestStore, testStore } from './test-store'

let dir: string
let store: TestStore
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kinfold-sample-'))
  store = testStore(dir)
  store.remember('parser keeps quotes', 1)
})
afterEach(() => {
  store.db.close()
  rmSync(dir, { recursive: true, force: true })
})

const pick = (count = 50, seed = 'one') => pickPrompts(store.db, { count, seed })
const ids = (picked: ReturnType<typeof pick>): number[] => picked.prompts.map((prompt) => prompt.id)
/** Put together here so the file holds no key-shaped text. */
const FAKE_KEY = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_')

test('the same seed picks the same prompts, another seed picks others, newest first', () => {
  for (let n = 1; n <= 30; n += 1) store.ask(`what did we decide about the parser, take ${n}`, 10 + n, n)
  const picked = pick(10)
  expect(ids(pick(10))).toEqual(ids(picked))
  expect(ids(pick(10, 'two'))).not.toEqual(ids(picked))
  expect(picked.prompts).toHaveLength(10)
  expect(picked.prompts.map((prompt) => prompt.at)).toEqual(picked.prompts.map((prompt) => prompt.at).sort((a, b) => b - a))
})

test('prompts are split evenly into a half to tune on and a half held back', () => {
  for (let n = 1; n <= 20; n += 1) store.ask(`question about the parser ${n}`, 10 + n, n)
  expect(pick(20).prompts.filter((prompt) => prompt.half === 'tuning')).toHaveLength(10)
})

test('a prompt that looks like it holds a secret is left out and counted', () => {
  store.ask(`use ${FAKE_KEY} for the parser release`, 10, 1)
  expect(pick()).toMatchObject({ prompts: [], leftOut: { secret: 1 } })
})

test('left out: nothing to search on, sent by the agent itself, expired, imported, and asked before there was any memory', () => {
  store.ask('<command-name>/clear</command-name>', 10, 1)
  store.ask('<task-notification>agent finished the parser</task-notification>', 11, 2)
  const expired = store.ask('an old question about the parser', 12, 3)
  store.db.query('UPDATE prompts SET text_expired_at = 1 WHERE id = ?').run(expired)
  const imported = store.ask('an imported question about the parser', 13, 4)
  store.db.query("INSERT INTO imported_rows (source, kind, source_id, row_id) VALUES ('claude-mem', 'prompt', 'x', ?)").run(imported)
  store.ask('asked before any memory existed', 0, 5)
  const kept = store.ask('does the parser keep quotes on export these days', 15, 6)
  expect(ids(pick())).toEqual([kept])
})

test('memory only this session wrote counts as nothing to give', () => {
  store.db.query('UPDATE observations SET session_id = ?').run(store.asking)
  store.ask('does the parser keep quotes', 10, 1)
  expect(pick()).toMatchObject({ prompts: [], leftOut: { nothingStored: 1 } })
})

test('a few words are a short prompt, and the prompt before it is named unless it holds a secret', () => {
  const first = store.ask('should we merge the parser change into the release branch now', 10, 1)
  const second = store.ask('yes, merge it', 11, 2)
  store.ask(`the key is ${FAKE_KEY}`, 12, 3)
  const fourth = store.ask('ok go on', 13, 4)
  const byId = new Map(pick().prompts.map((prompt) => [prompt.id, prompt]))
  expect(byId.get(first)).toMatchObject({ short: false, previousId: null })
  expect(byId.get(second)).toMatchObject({ short: true, previousId: first })
  expect(byId.get(fourth)).toMatchObject({ short: true, previousId: null })
})

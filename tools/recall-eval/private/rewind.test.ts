import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rewind } from './rewind'
import { type TestStore, at, testStore } from './test-store'

let dir: string
let store: TestStore
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kinfold-rewind-'))
  store = testStore(dir)
})
afterEach(() => {
  store.db.close()
  rmSync(dir, { recursive: true, force: true })
})

const hiddenBy = (id: number): number | null | undefined => store.db.query<{ by: number | null }, [number]>('SELECT contradicted_by AS by FROM observations WHERE id = ?').get(id)?.by
const back = (minutes: number, promptNumber = 1): void => rewind(store.db, { at: at(minutes), sessionId: store.asking, promptNumber })

test('a memory written after the prompt is gone, from the search index too', () => {
  const before = store.remember('parser keeps quotes', 1)
  store.remember('parser drops quotes', 10)
  back(5)
  expect(store.db.query<{ id: number }, []>("SELECT rowid AS id FROM observations_fts WHERE observations_fts MATCH 'parser'").all()).toEqual([{ id: before }])
})

test('a memory replaced after the prompt is current again; one replaced before it stays hidden', () => {
  const [early, earlier, late, newest] = [store.remember('a', 1), store.remember('b', 2), store.remember('c', 3), store.remember('d', 10)]
  store.replace(earlier!, early!, 2)
  store.replace(newest!, late!, 10)
  back(5)
  expect(hiddenBy(early!)).toBe(earlier!)
  expect(hiddenBy(late!)).toBeNull()
})

test('a link made after the prompt between two older memories does not hide either', () => {
  const [older, newer] = [store.remember('a', 1), store.remember('b', 2)]
  store.replace(newer!, older!, 10)
  back(5)
  expect(hiddenBy(older!)).toBeNull()
})

test('a memory replaced twice goes back to the first replacement', () => {
  const [first, second, third] = [store.remember('a', 1), store.remember('b', 2), store.remember('c', 10)]
  store.db.query('UPDATE observations SET contradicted_by = ? WHERE id = ?').run(third!, first!)
  store.db.query("INSERT INTO observation_links (from_id, to_id, kind, created_at) VALUES (?, ?, 'updates', ?)").run(second!, first!, at(2))
  back(5)
  expect(hiddenBy(first!)).toBe(second!)
})

test('what the session was sent for this prompt or later is forgotten; what it had before stays', () => {
  const ids = [store.remember('a', 1), store.remember('b', 1), store.remember('c', 1)]
  store.give([ids[0]!], 2, 'session_start')
  store.give([ids[1]!], 5)
  store.give([ids[2]!], 8)
  back(5)
  expect(store.db.query<{ ids: string }, []>('SELECT observation_ids AS ids FROM injections').all()).toEqual([{ ids: `[${ids[0]}]` }])
})

test('an answer already matched to this prompt goes even when its clock is behind', () => {
  store.give([store.remember('a', 1)], 4)
  store.db.query('UPDATE injections SET prompt_number = 3').run()
  back(5, 3)
  expect(store.db.query<{ n: number }, []>('SELECT count(*) AS n FROM injections').get()!.n).toBe(0)
})

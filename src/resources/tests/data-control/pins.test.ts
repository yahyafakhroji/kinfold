import { afterEach, beforeEach, expect, test } from 'bun:test'
import { MAX_PINS, pinMemory, unpinMemory } from '../../data-control/pins'
import { purge } from '../../data-control/purge'
import { DAY_MS, applyRetention, previewRetention } from '../../data-control/retention'
import { correctMemory, undoCorrection } from '../../data-control/user-memory'
import { PACK_CANDIDATES, rebuildPack } from '../../context/packs'
import { PACK_BUDGETS } from '../../context/types'
import { insertLinks, settleContradictions } from '../../store/observation-links'
import { observationDetail } from '../../store/memory-reads'
import { memoriesPage } from '../../store/list-reads'
import { mergeProjects } from '../../store/project-merge'
import { writeDataSettings } from '../../store/data-settings-store'
import { PROJECT, type TempStore, T0, openTempStore, seedSession } from '../observer/test-support'

let temp: TempStore
let session: number
const NOW = T0 + 60_000
const deps = { hmacKey: 'a'.repeat(64), epoch: 0, now: () => NOW }

beforeEach(() => {
  temp = openTempStore('kinfold-pins-')
  session = seedSession(temp.store, 'claude-code', 's1')
})
afterEach(() => temp.cleanup())

function memory(title: string, at: number = T0, project: string = PROJECT): number {
  return Number(temp.store.db.query(
    `INSERT INTO observations (project_key, session_id, host, type, title, evidence, content_hash, occurred_at, created_at)
     VALUES (?, ?, 'claude-code', 'decision', ?, 'tool-verified', ?, ?, ?)`,
  ).run(project, session, title, `hash-${title}`, at, at).lastInsertRowid)
}
const pin = (id: number) => pinMemory(temp.store.db, id, NOW)
const unpin = (id: number) => unpinMemory(temp.store.db, id, NOW)
const detail = (id: number) => observationDetail(temp.store.db, id)
const packIds = (): number[] => rebuildPack(temp.store.db, PROJECT, 'claude-code', NOW)!.observationIds
function correct(id: number, text: string): number {
  const outcome = correctMemory(temp.store.db, id, text, deps)
  if (!outcome.ok) throw new Error(outcome.error)
  return outcome.id
}
function replaceBy(from: number, to: number): number {
  insertLinks(temp.store.db, from, [{ kind: 'contradicts', observationId: to }], NOW)
  return settleContradictions(temp.store.db, [to])
}

test('pinning and unpinning say what changed, and a second time changes nothing', () => {
  const id = memory('Deploys run from release')
  expect(pin(id)).toEqual({ ok: true, id, changed: true, pinned: 1, limit: MAX_PINS, projectKey: PROJECT })
  expect(pin(id)).toMatchObject({ ok: true, changed: false, pinned: 1 })
  expect(detail(id)?.pinned).toBe(true)
  expect(unpin(id)).toMatchObject({ ok: true, changed: true, pinned: 0, replacedBy: null })
  expect(unpin(id)).toMatchObject({ ok: true, changed: false })
  expect(detail(id)?.pinned).toBe(false)
  expect(pin(999)).toEqual({ ok: false, status: 404, error: 'no memory #999' })
  expect(unpin(999)).toEqual({ ok: false, status: 404, error: 'no memory #999' })
})

test('a pinned memory comes first at session start, though hundreds are newer, and before one the user wrote', () => {
  const old = memory('The oldest rule of all', T0 - 400 * DAY_MS)
  temp.store.db.transaction(() => {
    for (let n = 0; n < PACK_CANDIDATES + 5; n += 1) memory(`Fact ${n.toString(36)}x${(n * 7919).toString(36)} about module${n}`, T0 + n)
  })()
  const replaced = memory('A wrong claim')
  const mine = correct(replaced, 'What is true instead')
  expect(packIds()[0]).toBe(mine)
  expect(packIds()).not.toContain(old)
  pin(old)
  expect(packIds().slice(0, 2)).toEqual([old, mine])
})

test('a pinned status note stays past the day such notes are given', () => {
  const note = memory('CI run green', NOW - 5 * DAY_MS)
  memory('Something else')
  expect(packIds()).not.toContain(note)
  pin(note)
  expect(packIds()[0]).toBe(note)
})

test('the most pins a project can have fit the smallest pack, and one more is refused with the list', () => {
  const ids = Array.from({ length: MAX_PINS }, (_, n) => memory(`${String.fromCharCode(97 + n).repeat(12)} ${`word${n} `.repeat(40)}`))
  for (const id of ids) expect(pin(id).ok).toBe(true)
  const pack = rebuildPack(temp.store.db, PROJECT, 'opencode', NOW)!
  expect(new Set(pack.observationIds)).toEqual(new Set(ids))
  expect(pack.tokenCount).toBeLessThanOrEqual(PACK_BUDGETS.opencode)
  const refused = pin(memory('One too many'))
  if (refused.ok) throw new Error('pinned')
  expect(refused.status).toBe(409)
  expect(refused.error).toContain(`already has ${MAX_PINS} pinned memories`)
  for (const id of ids) expect(refused.error).toContain(`#${id} `)
  unpin(ids[0]!)
  expect(pin(memory('Fits now')).ok).toBe(true)
})

test('the limit is per project, and a merge past it keeps every pin', () => {
  temp.store.db.run("INSERT INTO projects (key, key_kind, display_name, created_at) VALUES ('other', 'path', 'other', 1)")
  for (let n = 0; n < MAX_PINS; n += 1) pin(memory(`Pin ${n}`))
  const theirs = memory('Theirs', T0, 'other')
  expect(pin(theirs)).toMatchObject({ ok: true, pinned: 1 })
  expect(mergeProjects(temp.store.db, 'other', PROJECT, NOW, { dryRun: false }).ok).toBe(true)
  expect(detail(theirs)?.pinned).toBe(true)
  expect(pin(memory('Next')).ok).toBe(false)
})

test('retention keeps a pinned memory and does not count it; a purge by name still removes it', () => {
  const pinned = memory('Kept', NOW - 90 * DAY_MS)
  const loose = memory('Expires', NOW - 90 * DAY_MS)
  pin(pinned)
  const change = { retention: { observations: 30 } }
  expect(previewRetention(temp.store.db, change, NOW).tables.observations.rows).toBe(1)
  writeDataSettings(temp.store.db, change, NOW)
  expect(applyRetention(temp.store.db, NOW).observations).toBe(1)
  expect(detail(loose)).toBeNull()
  expect(detail(pinned)?.pinned).toBe(true)
  purge(temp.store.db, { kind: 'observation', id: pinned }, { dryRun: false, now: () => NOW })
  expect(detail(pinned)).toBeNull()
})

test('an agent cannot replace a pinned memory; what it said applies once the pin is gone', () => {
  const id = memory('Port is 8080')
  pin(id)
  const newer = memory('Port is 9090', T0 + 5)
  expect(replaceBy(newer, id)).toBe(0)
  expect(detail(id)?.contradictedBy).toBeNull()
  expect(unpin(id)).toMatchObject({ ok: true, replacedBy: newer })
  expect(detail(id)?.contradictedBy).toBe(newer)
})

test('a replaced memory cannot be pinned; the answer names the one that can', () => {
  const id = memory('Old')
  const newer = memory('New', T0 + 5)
  replaceBy(newer, id)
  expect(pin(id)).toEqual({ ok: false, status: 409, error: `#${id} is replaced by #${newer}; pin #${newer} instead` })
})

test('correcting a pinned memory pins the correction, and undo gives the pin back', () => {
  const id = memory('Port is 8080')
  pin(id)
  const right = correct(id, 'Port is 9090')
  expect(detail(right)?.pinned).toBe(true)
  // The pair counts once: only what agents are given fills a place.
  expect(pin(right)).toMatchObject({ changed: false, pinned: 1 })
  undoCorrection(temp.store.db, right, deps)
  expect(detail(id)).toMatchObject({ pinned: true, contradictedBy: null })
})

test('a correction unpinned, or pinned on its own, does not pin the old memory again', () => {
  const id = memory('Port is 8080')
  pin(id)
  const right = correct(id, 'Port is 9090')
  const again = correct(right, 'Port is 9191')
  unpin(again)
  undoCorrection(temp.store.db, again, deps)
  undoCorrection(temp.store.db, right, deps)
  expect(detail(id)?.pinned).toBe(false)
  const second = correct(id, 'Port is 7070')
  pin(second)
  undoCorrection(temp.store.db, second, deps)
  expect(detail(id)?.pinned).toBe(false)
})

test('the stored packs follow a pin at once, and the list marks the row', () => {
  memory('Newer thing', T0 + 9)
  const id = memory('Older thing')
  packIds()
  pin(id)
  const stored = temp.store.db.query("SELECT observation_ids AS ids FROM context_packs WHERE host_profile = 'claude-code'").get() as { ids: string }
  expect(JSON.parse(stored.ids)[0]).toBe(id)
  const { rows } = memoriesPage(temp.store.db, { host: null, project: null, type: null, device: null, match: null, sort: 'age', dir: 'desc', page: 1, pageSize: 10 })
  expect(rows.map((row) => [row.title, row.pinned])).toEqual([['Newer thing', false], ['Older thing', true]])
})

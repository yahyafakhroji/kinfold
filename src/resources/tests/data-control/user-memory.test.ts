import { afterEach, beforeEach, expect, test } from 'bun:test'
import type { EvidenceStrength } from '../../../system/evidence'
import { correctMemory, MAX_MEMORY_CHARS, parseMemoryText, rememberText, undoCorrection } from '../../data-control/user-memory'
import { rebuildPack } from '../../context/packs'
import { buildDelta } from '../../context/delta'
import { insertLinks, settleContradictions } from '../../store/observation-links'
import { observationDetail } from '../../store/memory-reads'
import { packObservations } from '../../store/context-store'
import { PROJECT, type TempStore, T0, openTempStore, seedSession } from '../observer/test-support'

let temp: TempStore
let session: number
let clock: number
const deps = { hmacKey: 'a'.repeat(64), epoch: 0, now: () => (clock += 1) }

beforeEach(() => {
  temp = openTempStore('sam-user-memory-')
  session = seedSession(temp.store, 'claude-code', 's1')
  clock = T0 + 1_000
})
afterEach(() => temp.cleanup())

function agentMemory(title: string, evidence: EvidenceStrength = 'tool-verified', at: number = T0, host: string = 'claude-code'): number {
  return Number(temp.store.db.query(
    `INSERT INTO observations (project_key, session_id, host, type, title, evidence, content_hash, occurred_at, created_at)
     VALUES (?, ?, ?, 'decision', ?, ?, ?, ?, ?)`,
  ).run(PROJECT, session, host, title, evidence, `hash-${title}`, at, at).lastInsertRowid)
}
const detail = (id: number) => observationDetail(temp.store.db, id)
const hiddenBy = (id: number): number | null | undefined => detail(id)?.contradictedBy
const remember = (text: string): number => rememberText(temp.store.db, PROJECT, text, deps).id
function correct(id: number, text: string): number {
  const outcome = correctMemory(temp.store.db, id, text, deps)
  if (!outcome.ok) throw new Error(outcome.error)
  return outcome.id
}
function overturn(from: number, to: number): number {
  insertLinks(temp.store.db, from, [{ kind: 'contradicts', observationId: to }], clock)
  return settleContradictions(temp.store.db, [to])
}

test('a remembered text is stored as the user\'s own, with no session', () => {
  expect(detail(remember('Deploys go through the staging branch'))).toMatchObject({
    title: 'Deploys go through the staging branch', narrative: '', host: 'user', evidence: 'user-stated', sessionId: null, projectKey: PROJECT, contradictedBy: null,
  })
})

test('a long or many-line text keeps all its words, under a title of one line', () => {
  const text = `Deploys go through staging\n${'and then to production '.repeat(20)}`.trim()
  const stored = detail(remember(text))!
  expect(stored.narrative).toBe(text)
  expect(stored.title.length).toBeLessThanOrEqual(200)
  expect(stored.title).not.toContain('\n')
  expect(stored.title.startsWith('Deploys go through staging and then')).toBe(true)
})

test('a secret in the text is replaced before it is stored, and counted', () => {
  const secret = `ghp_${'A1b2C3d4E5'.repeat(4)}`.slice(0, 40)
  const saved = rememberText(temp.store.db, PROJECT, `The bot signs in with ${secret}`, deps)
  expect(saved.hidden).toBe(1)
  expect(JSON.stringify(detail(saved.id))).not.toContain(secret)
})

test('the same text twice is one memory, but comes back when the first one was corrected', () => {
  const first = rememberText(temp.store.db, PROJECT, 'We use pnpm', deps)
  expect(rememberText(temp.store.db, PROJECT, 'We use pnpm', deps)).toEqual({ ...first, already: true })
  correct(first.id, 'We use bun')
  const again = rememberText(temp.store.db, PROJECT, 'We use pnpm', deps)
  expect(again.already).toBe(false)
  expect(again.id).not.toBe(first.id)
})

test('a correction replaces a memory a tool backs, keeps its kind, and links to it', () => {
  const wrong = agentMemory('Deploys run from main')
  const right = correct(wrong, 'Deploys run from the release branch')
  expect(hiddenBy(wrong)).toBe(right)
  expect(detail(right)).toMatchObject({ type: 'decision', host: 'user', contradicts: [wrong], correctedByUser: false })
  expect(detail(wrong)?.correctedByUser).toBe(true)
})

test('a correction dated before the memory it corrects, by a clock that ran ahead, still replaces it', () => {
  const wrong = agentMemory('Written ahead of time', 'tool-verified', T0 + 9_000_000)
  expect(hiddenBy(wrong)).toBeNull()
  const right = correct(wrong, 'What is true')
  expect(hiddenBy(wrong)).toBe(right)
})

test('nothing an agent learns replaces a memory the user wrote; the user can', () => {
  const mine = remember('Tests run on every push')
  for (const evidence of ['tool-verified', 'user-stated', 'interpretation'] as const) {
    expect(overturn(agentMemory(`agent says no (${evidence})`, evidence, clock + 5_000), mine)).toBe(0)
  }
  // A session of an agent that calls itself "user" is still an agent.
  expect(overturn(agentMemory('from an agent named user', 'tool-verified', clock + 5_000, 'user'), mine)).toBe(0)
  expect(hiddenBy(mine)).toBeNull()
  const newer = correct(mine, 'Tests run on every pull request')
  expect(hiddenBy(mine)).toBe(newer)
})

test('a memory that is unknown or already replaced is not corrected', () => {
  expect(correctMemory(temp.store.db, 999, 'x', deps)).toEqual({ ok: false, status: 404, error: 'no memory #999' })
  const wrong = agentMemory('Old claim')
  const right = correct(wrong, 'New claim')
  expect(correctMemory(temp.store.db, wrong, 'Another', deps)).toEqual({ ok: false, status: 409, error: `#${wrong} is already replaced by #${right}; correct #${right} instead` })
})

test('undo takes the correction away and brings the old memory back, by either id', () => {
  for (const by of ['old', 'new'] as const) {
    const wrong = agentMemory(`Claim ${by}`)
    const right = correct(wrong, `Correction ${by}`)
    expect(undoCorrection(temp.store.db, by === 'old' ? wrong : right, deps)).toEqual({ ok: true, removed: right, restored: wrong })
    expect(detail(right)).toBeNull()
    expect(hiddenBy(wrong)).toBeNull()
  }
})

test('undo refuses what is not a correction, and one that was corrected again', () => {
  const plain = agentMemory('Just a memory')
  expect(undoCorrection(temp.store.db, plain, deps)).toEqual({ ok: false, status: 409, error: `#${plain} is not a correction` })
  const mine = remember('Not a correction either')
  expect(undoCorrection(temp.store.db, mine, deps)).toMatchObject({ ok: false, status: 409 })
  expect(undoCorrection(temp.store.db, 999, deps)).toEqual({ ok: false, status: 404, error: 'no memory #999' })
  const first = correct(plain, 'First correction')
  const second = correct(first, 'Second correction')
  expect(undoCorrection(temp.store.db, plain, deps)).toEqual({ ok: false, status: 409, error: `#${first} was corrected again by #${second}; undo #${second} first` })
  expect(hiddenBy(plain)).toBe(first)
})

test('undo leaves alone a memory an agent replaced', () => {
  const old = agentMemory('Agent one says')
  expect(overturn(agentMemory('Agent two says', 'tool-verified', T0 + 5), old)).toBe(1)
  expect(detail(old)?.correctedByUser).toBe(false)
  expect(undoCorrection(temp.store.db, old, deps)).toMatchObject({ ok: false, status: 409 })
})

test('the user\'s memory leads the session-start pack and the mid-session update, over newer tool-backed ones', () => {
  const mine = remember('Never edit generated files by hand')
  agentMemory('Build script writes the client', 'tool-verified', clock + 60_000)
  const pack = rebuildPack(temp.store.db, PROJECT, 'claude-code', clock + 120_000)!
  expect(pack.observationIds[0]).toBe(mine)
  expect(pack.body).toContain('[user · ')
  const delta = buildDelta({ projectName: 'repo', observations: packObservations(temp.store.db, PROJECT, 10), budgetTokens: 400, now: clock + 120_000 })
  expect(delta.observationIds[0]).toBe(mine)
})

test('the stored packs follow at once, for a reader that cannot rebuild them', () => {
  const wrong = agentMemory('Port is 8080')
  rebuildPack(temp.store.db, PROJECT, 'default', clock)
  const right = correct(wrong, 'Port is 9090')
  const body = (): string => (temp.store.db.query("SELECT body FROM context_packs WHERE host_profile = 'default'").get() as { body: string }).body
  expect(body()).toContain('Port is 9090')
  undoCorrection(temp.store.db, right, deps)
  expect(body()).not.toContain('Port is 9090')
})

test('text is checked: a string with words, up to the limit', () => {
  expect(parseMemoryText('  Use tabs \n')).toEqual({ ok: true, value: 'Use tabs' })
  expect(parseMemoryText(' \n ')).toMatchObject({ ok: false })
  expect(parseMemoryText(4)).toMatchObject({ ok: false })
  expect(parseMemoryText('x'.repeat(MAX_MEMORY_CHARS))).toMatchObject({ ok: true })
  expect(parseMemoryText('x'.repeat(MAX_MEMORY_CHARS + 1))).toMatchObject({ ok: false })
})

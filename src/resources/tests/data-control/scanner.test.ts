import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { seedObservation } from '../context/test-support'
import { type TempStore, T0, openTempStore, seedEvent, seedSession } from '../observer/test-support'
import { RULES_VERSION } from '../../redaction/rules'
import { listFindings } from '../../store/findings-store'
import { embeddingInputs, upsertVectors } from '../../store/vector-store'
import { SCAN_TABLES, unscannedRows } from '../../store/scan-store'
import { insertPrompt } from '../../store/writes'
import { resolveFinding } from '../../data-control/resolve'
import { describeScan, scanBatch, scanUntil } from '../../data-control/scanner'
import { FRAGMENT, HMAC_KEY, ftsMatch, markV1 } from './test-support'

let temp: TempStore
let session: number
beforeEach(() => {
  temp = openTempStore('sam-scan-')
  session = seedSession(temp.store, 'claude-code', 'cc-1')
})
afterEach(() => temp.cleanup())

const options = { hmacKey: HMAC_KEY, now: () => T0 + 1_000 }
const all = (sql: string) => temp.store.db.query(sql).all() as Record<string, unknown>[]
const versions = (table: string) => all(`SELECT DISTINCT scanned_version AS v FROM ${table}`).map((row) => row.v)

/** An event stored before rules v2 kept the fragment: v1 had no key_fragment rule. */
function seedV1Leak(): string {
  const id = seedEvent(temp.store, session, { kind: 'tool_result', at: T0, promptNumber: 1, tool: { name: 'Bash', output: `the key starts ${FRAGMENT} in the log`, exitCode: 0 } })
  seedEvent(temp.store, session, { kind: 'tool_result', at: T0 + 1, promptNumber: 1, tool: { name: 'Bash', output: '12 pass, nothing secret', exitCode: 0 } })
  markV1(temp, 'events')
  return id
}

test('the scanner finds a fragment a v1 row kept, without storing, logging or returning the value', async () => {
  const eventId = seedV1Leak()
  const result = await scanUntil(temp.store.db, options, 5_000)
  expect(result).toMatchObject({ scanned: 2, findings: 1, byRule: { key_fragment: 1 }, remaining: 0 })
  const findings = listFindings(temp.store.db, { action: 'pending', limit: 10 })
  expect(findings).toEqual([expect.objectContaining({ table: 'events', rowId: eventId, field: 'tool.output', rule: 'key_fragment', ruleVersion: RULES_VERSION, matches: 1, action: 'pending' })])
  const stored = JSON.stringify(all('SELECT * FROM redaction_findings'))
  for (const text of [stored, JSON.stringify(result), describeScan(result)]) {
    expect(text).not.toContain(FRAGMENT)
    expect(text).not.toContain('Qz7Wx')
  }
  // Scanning does not rewrite the row.
  expect(String(all(`SELECT payload FROM events WHERE event_id = '${eventId}'`)[0]!.payload)).toContain(FRAGMENT)
  expect(versions('events')).toEqual([RULES_VERSION])
})

test('a second run finds nothing new, and rows written under the current rules are not re-checked', async () => {
  seedV1Leak()
  await scanUntil(temp.store.db, options, 5_000)
  expect(scanBatch(temp.store.db, options)).toMatchObject({ scanned: 0, findings: 0, remaining: 0 })
  seedEvent(temp.store, session, { kind: 'tool_result', at: T0 + 2, tool: { name: 'Bash', output: FRAGMENT } })
  expect(scanBatch(temp.store.db, options)).toMatchObject({ scanned: 0, findings: 0 })
  expect(listFindings(temp.store.db, { action: null, limit: 10 })).toHaveLength(1)
})

test('observer output is checked once on its own, since no rule ran over it on write', () => {
  const id = seedObservation(temp.store, { sessionId: session, projectKey: 'org/repo', host: 'claude-code', title: `Key ${FRAGMENT} found in summary file`, at: T0 })
  insertPrompt(temp.store.db, { sessionId: session, promptNumber: 1, text: 'a clean prompt', occurredAt: T0 })
  const result = scanBatch(temp.store.db, options)
  expect(result).toMatchObject({ scanned: 1, findings: 1, byRule: { key_fragment: 1 } })
  expect(listFindings(temp.store.db, { action: 'pending', limit: 10 })).toEqual([expect.objectContaining({ table: 'observations', rowId: String(id), field: 'title' })])
})

test('a row stored before file bodies were withheld from input is a finding, so its secret can be redacted', () => {
  const output = '<withheld reason="sensitive_path" lines="1" chars="12"/>'
  seedEvent(temp.store, session, { kind: 'tool_result', at: T0, tool: { name: 'Write', input: { file_path: '/repo/.env', content: 'STRIPE_KEY=plain-value-no-rule-knows' }, output, withheld: 'sensitive_path' } })
  seedEvent(temp.store, session, { kind: 'tool_result', at: T0 + 1, tool: { name: 'Write', input: { file_path: '/repo/.env', content: '<withheld reason="sensitive_path" chars="35"/>' }, output, withheld: 'sensitive_path' } })
  markV1(temp, 'events')
  expect(scanBatch(temp.store.db, options)).toMatchObject({ scanned: 2, findings: 1, byRule: { sensitive_path: 1 } })
})

test('an intact withheld marker and existing redaction markers are not findings', () => {
  seedEvent(temp.store, session, { kind: 'tool_result', at: T0, tool: { name: 'Bash', input: { command: 'printenv' }, output: '<withheld reason="sensitive_command" lines="3" chars="90"/>', withheld: 'sensitive_command' } })
  seedEvent(temp.store, session, { kind: 'tool_result', at: T0 + 1, tool: { name: 'Bash', output: 'token <redacted type="openrouter_key" ref="0a1b2c3d"/> used' } })
  markV1(temp, 'events')
  expect(scanBatch(temp.store.db, options)).toMatchObject({ scanned: 2, findings: 0 })
})

test('batches stay small: a batch of 1 leaves the rest for later ticks', () => {
  seedV1Leak()
  expect(scanBatch(temp.store.db, { ...options, batchSize: 1 })).toMatchObject({ scanned: 1, remaining: 1 })
  expect(scanBatch(temp.store.db, { ...options, batchSize: 1 })).toMatchObject({ scanned: 1, remaining: 0 })
})

test('a batch is read in the order rows were stored, straight from the index, so a large backlog is not read and sorted for each one', () => {
  // Ids whose text order is the reverse of the order they were stored in.
  for (let at = 0; at < 3; at += 1) seedEvent(temp.store, session, { kind: 'tool_result', at: T0 + at, tool: { name: 'Bash', output: `row ${at}` } })
  temp.store.db.run("UPDATE events SET event_id = printf('%026d', 100 - rowid)")
  markV1(temp, 'events')
  const oldestFirst = all('SELECT event_id AS id FROM events ORDER BY rowid').map((row) => row.id)
  expect(unscannedRows(temp.store.db, 'events', RULES_VERSION, 10).map((row) => row.rowId)).toEqual(oldestFirst as string[])

  const query = spyOn(temp.store.db, 'query')
  try {
    for (const table of SCAN_TABLES) unscannedRows(temp.store.db, table, RULES_VERSION, 10)
    const asked = query.mock.calls.map(([sql]) => String(sql))
    query.mockRestore()
    expect(asked).toHaveLength(SCAN_TABLES.length)
    for (const sql of asked) {
      const plan = temp.store.db.query<{ detail: string }, { version: number; limit: number }>(`EXPLAIN QUERY PLAN ${sql}`).all({ version: RULES_VERSION, limit: 10 }).map((step) => step.detail).join('; ')
      expect(plan).toContain('_by_scan')
      expect(plan).not.toContain('TEMP B-TREE')
    }
  } finally {
    query.mockRestore()
  }
})

test('resolve redact rewrites the field in place with the current rules and settles the finding', async () => {
  const eventId = seedV1Leak()
  await scanUntil(temp.store.db, options, 5_000)
  const [finding] = listFindings(temp.store.db, { action: 'pending', limit: 1 })
  const outcome = resolveFinding(temp.store.db, finding!.id, 'redact', options)
  expect(outcome).toMatchObject({ ok: true, finding: { action: 'redacted', resolvedAt: T0 + 1_000 }, purge: null })
  const row = all(`SELECT payload, redactions, rules_version AS r, scanned_version AS s FROM events WHERE event_id = '${eventId}'`)[0]!
  expect(String(row.payload)).not.toContain(FRAGMENT)
  expect(String(row.payload)).toContain('<redacted type=\\"key_fragment\\"')
  expect(JSON.parse(String(row.redactions))).toContainEqual({ field: 'tool.output', rule: 'key_fragment', count: 1 })
  expect([row.r, row.s]).toEqual([RULES_VERSION, RULES_VERSION])
  expect(resolveFinding(temp.store.db, finding!.id, 'redact', options)).toEqual({ ok: false, status: 409, error: 'finding is already redacted' })
  expect(resolveFinding(temp.store.db, 9_999, 'purge', options)).toEqual({ ok: false, status: 404, error: 'no such finding' })
})

test('resolve redact on an observation drops its vector, and the indexer re-embeds the redacted text', () => {
  const leaky = seedObservation(temp.store, { sessionId: session, projectKey: 'org/repo', host: 'claude-code', title: `Vector ${FRAGMENT} leak`, at: T0 })
  const space = { model: 'm', dims: 4 }
  const [input] = embeddingInputs(temp.store.db, space, 10)
  expect(input!.text).toContain(FRAGMENT)
  upsertVectors(temp.store.db, 'm', [{ id: leaky, contentHash: input!.contentHash, vector: Float32Array.from([1, 0, 0, 0]) }], T0)
  scanBatch(temp.store.db, options)
  const [finding] = listFindings(temp.store.db, { action: 'pending', limit: 10 })
  expect(resolveFinding(temp.store.db, finding!.id, 'redact', options).ok).toBe(true)
  // The vector was embedded from the leaked text; it goes with the rewrite, so search can no longer match on it.
  expect(all(`SELECT observation_id FROM observation_vectors WHERE observation_id = ${leaky}`)).toEqual([])
  const [again] = embeddingInputs(temp.store.db, space, 10)
  expect(again!.id).toBe(leaky)
  expect(again!.text).not.toContain(FRAGMENT)
})

test('a vector embedded from the old text while a redaction lands is not written back', () => {
  const leaky = seedObservation(temp.store, { sessionId: session, projectKey: 'org/repo', host: 'claude-code', title: `Racing ${FRAGMENT} leak`, at: T0 })
  const space = { model: 'm', dims: 4 }
  // The indexer reads the leaked text, then waits on the embedder ...
  const [inFlight] = embeddingInputs(temp.store.db, space, 10)
  // ... while the finding is redacted.
  scanBatch(temp.store.db, options)
  const [finding] = listFindings(temp.store.db, { action: 'pending', limit: 10 })
  expect(resolveFinding(temp.store.db, finding!.id, 'redact', options).ok).toBe(true)
  const written = upsertVectors(temp.store.db, 'm', [{ id: leaky, contentHash: inFlight!.contentHash, text: inFlight!.text, vector: Float32Array.from([1, 0, 0, 0]) }], T0)
  expect(written).toBe(0)
  expect(all(`SELECT observation_id FROM observation_vectors WHERE observation_id = ${leaky}`)).toEqual([])
  // The row stays in the backlog, with the redacted text.
  const [next] = embeddingInputs(temp.store.db, space, 10)
  expect(next!.id).toBe(leaky)
  expect(next!.text).not.toContain(FRAGMENT)
})

test('resolve redact on an observation updates FTS; resolve purge deletes the row through the purge path', () => {
  const kept = seedObservation(temp.store, { sessionId: session, projectKey: 'org/repo', host: 'claude-code', title: `Leaky ${FRAGMENT} qxredactword`, at: T0 })
  const purged = seedObservation(temp.store, { sessionId: session, projectKey: 'org/repo', host: 'claude-code', title: `Also ${FRAGMENT} qxpurgeword`, at: T0 + 1 })
  scanBatch(temp.store.db, options)
  const byRow = new Map(listFindings(temp.store.db, { action: 'pending', limit: 10 }).map((finding) => [finding.rowId, finding.id]))
  expect(resolveFinding(temp.store.db, byRow.get(String(kept))!, 'redact', options).ok).toBe(true)
  expect(ftsMatch(temp, 'qxredactword')).toEqual([kept])
  expect(String(all(`SELECT title FROM observations WHERE id = ${kept}`)[0]!.title)).not.toContain(FRAGMENT)

  const outcome = resolveFinding(temp.store.db, byRow.get(String(purged))!, 'purge', options)
  expect(outcome).toMatchObject({ ok: true, finding: { action: 'purged' }, purge: { counts: { observations: 1, findings: 1 } } })
  expect(ftsMatch(temp, 'qxpurgeword')).toEqual([])
  expect(all(`SELECT id FROM observations WHERE id = ${purged}`)).toEqual([])
})

test('an on-demand scan lets other work through between slices, stops at its budget, and says what is left', async () => {
  for (let index = 0; index < 30; index += 1) seedEvent(temp.store, session, { kind: 'tool_result', at: T0 + index, promptNumber: 1, tool: { name: 'Bash', output: `line ${index}`, exitCode: 0 } })
  markV1(temp, 'events')
  let pauses = 0
  let ranBetween = 0
  // Three rows per batch and a slice that ends after each batch: the pause is taken between batches.
  const realNow = Date.now
  let clock = realNow()
  Date.now = () => (clock += 60)
  try {
    const result = await scanUntil(temp.store.db, { ...options, batchSize: 3 }, 60_000, async () => {
      pauses += 1
      // What a hook would see mid-scan: the store answers, with some rows done and some not.
      ranBetween += (temp.store.db.query(`SELECT count(*) AS n FROM events WHERE scanned_version < ${RULES_VERSION}`).get() as { n: number }).n > 0 ? 1 : 0
    })
    expect(result).toMatchObject({ scanned: 30, remaining: 0 })
    expect(pauses).toBeGreaterThanOrEqual(9)
    expect(ranBetween).toBeGreaterThan(0)

    // A budget that ends first: the answer carries the rows still waiting.
    markV1(temp, 'events')
    const cut = await scanUntil(temp.store.db, { ...options, batchSize: 3 }, 100, async () => {})
    expect(cut.scanned).toBeGreaterThan(0)
    expect(cut.scanned).toBeLessThan(30)
    expect(cut.remaining).toBe(30 - cut.scanned)
  } finally {
    Date.now = realNow
  }
})

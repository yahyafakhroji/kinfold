import { afterEach, beforeEach, expect, test } from 'bun:test'
import { FORMAT_RULES, PREFIXED_RULES } from '../../redaction/rules'
import { RULE_ORDER } from '../../redaction/rule-order'
import { countFindings, insertFinding, listFindings, pendingByRule, resolveRowFindings } from '../../store/findings-store'
import { type TempStore, T0, openTempStore } from '../observer/test-support'

let temp: TempStore
beforeEach(() => {
  temp = openTempStore('kinfold-findings-')
})
afterEach(() => temp.cleanup())

const add = (rule: string, rowId: string, at: number): boolean =>
  insertFinding(temp.store.db, { table: 'events', rowId, field: 'payload', rule, ruleVersion: 1, matches: 1, foundAt: T0 + at })
const rulesListed = (query: Partial<Parameters<typeof listFindings>[1]> = {}): string[] =>
  listFindings(temp.store.db, { action: 'pending', rule: null, limit: 10, ...query }).map((finding) => `${finding.rule} ${finding.rowId}`)

test('pending findings list real key formats first and random-looking text last, newest first within a type', () => {
  add('aws_access_key', 'old', 1)
  add('keyed_value', 'a', 2)
  add('aws_access_key', 'new', 3)
  add('bearer_token', 'b', 4)
  add('high_entropy', 'c', 5)
  expect(rulesListed()).toEqual(['aws_access_key new', 'aws_access_key old', 'bearer_token b', 'keyed_value a', 'high_entropy c'])
  // The limit cuts the least serious, not the oldest.
  expect(rulesListed({ limit: 2 })).toEqual(['aws_access_key new', 'aws_access_key old'])
  expect(Object.keys(pendingByRule(temp.store.db))).toEqual(['aws_access_key', 'bearer_token', 'keyed_value', 'high_entropy'])
})

test('a type lists only its own findings, and the count covers what the limit left out', () => {
  add('high_entropy', 'a', 1)
  add('high_entropy', 'b', 2)
  add('jwt', 'c', 3)
  expect(rulesListed({ rule: 'high_entropy', limit: 1 })).toEqual(['high_entropy b'])
  expect(countFindings(temp.store.db, { action: 'pending', rule: 'high_entropy' })).toBe(2)
  expect(countFindings(temp.store.db, { action: 'pending', rule: null })).toBe(3)
  resolveRowFindings(temp.store.db, 'events', ['c'], 'redacted', T0)
  expect(countFindings(temp.store.db, { action: 'pending', rule: null })).toBe(2)
  expect(countFindings(temp.store.db, { action: null, rule: null })).toBe(3)
  expect(rulesListed({ rule: 'jwt' })).toEqual([])
  expect(rulesListed({ action: null, rule: 'jwt' })).toEqual(['jwt c'])
})

test('with every state asked for, the newest still come first', () => {
  add('jwt', 'a', 1)
  add('high_entropy', 'b', 2)
  expect(rulesListed({ action: null })).toEqual(['high_entropy b', 'jwt a'])
})

test('a type this build does not know sorts before the guesses, so it is not buried', () => {
  add('high_entropy', 'a', 1)
  add('keyed_value', 'b', 2)
  add('from_a_newer_build', 'c', 3)
  expect(rulesListed()).toEqual(['from_a_newer_build c', 'keyed_value b', 'high_entropy a'])
})

test('every redaction rule has a place in the order', () => {
  const rules = [...FORMAT_RULES, ...PREFIXED_RULES].map((rule) => rule.name)
  expect([...new Set([...rules, 'pem_private_key', 'high_entropy'])].filter((rule) => !RULE_ORDER.includes(rule))).toEqual([])
})

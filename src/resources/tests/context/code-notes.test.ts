import { expect, test } from 'bun:test'
import { codeNotes } from '../../context/code-notes'
import { compareStrength } from '../../context/merge'
import { renderItem } from '../../context/pack'
import type { PackObservation } from '../../context/types'

const row = (id: number, extra: Partial<PackObservation> = {}): PackObservation =>
  ({ id, host: 'codex', title: `Memory ${id}`, evidence: 'tool-verified', contradictedBy: null, contradictionKind: null, occurredAt: 0, confirmedBy: 0, ...extra })
const line = (extra: Partial<PackObservation>): string => renderItem({ lead: row(1, extra), members: [row(1, extra)], alsoSeenBy: [] }, 0)

test('a memory without a mark reads as before', () => {
  expect(codeNotes(row(1))).toEqual([])
  expect(codeNotes(row(1, { filesGone: 0, namesGone: '[]' }))).toEqual([])
})

test('the line says when every cited file was deleted, or which names left the code', () => {
  expect(line({ filesGone: 1, namesGone: '["oldName"]' })).toEndWith('Memory 1 (#1) (its files were deleted)')
  expect(line({ filesGone: 0, namesGone: '["oldName"]' })).toEndWith('(#1) (no longer in the code: oldName)')
  expect(line({ filesGone: 0, namesGone: '["a1","b2","c3","d4"]' })).toEndWith('(no longer in the code: a1, b2 and 2 more)')
})

test('a contradicted memory keeps only that note, which says more', () => {
  expect(line({ filesGone: 1, contradictedBy: 9, contradictionKind: 'updates' })).toEndWith('(#1) (updated by #9)')
})

test('deleted files rank a memory below other lasting memory and above status notes; a gone name does not move it', () => {
  const rows = [
    row(1, { title: 'CI run green', occurredAt: 9 }), row(2, { filesGone: 1, occurredAt: 8 }),
    row(3, { evidence: 'interpretation' }), row(4, { namesGone: '["oldName"]', filesGone: 0, occurredAt: 7 }),
  ]
  expect(rows.sort(compareStrength).map(({ id }) => id)).toEqual([4, 3, 2, 1])
})

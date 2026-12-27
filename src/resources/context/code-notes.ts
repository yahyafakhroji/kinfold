// What a recalled line says when the code has moved on since the memory was
// written (the marks of src/resources/code-state). The note states a fact
// about files and names and leaves the judgement to the reader: "removed the
// old parser" cites a deleted file and is still true.

import { stringList } from '../store/json-list'

/** Names a line shows; the rest are counted, and get_observations lists them all. */
const SHOWN_NAMES = 2

export interface CodeMarked {
  filesGone?: number | null
  namesGone?: string | null
}

export function hasGoneFiles(row: CodeMarked): boolean {
  return row.filesGone === 1
}

export function codeNotes(row: CodeMarked): string[] {
  if (hasGoneFiles(row)) return ['its files were deleted']
  const names = stringList(row.namesGone ?? '[]')
  if (names.length === 0) return []
  const more = names.length > SHOWN_NAMES ? ` and ${names.length - SHOWN_NAMES} more` : ''
  return [`no longer in the code: ${names.slice(0, SHOWN_NAMES).join(', ')}${more}`]
}

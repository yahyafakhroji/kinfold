// Reads an agent's JSON config for a merge. Some agents accept JSON with
// comments or trailing commas (Zed, VS Code settings); writing such a file
// back through JSON.stringify would drop the user's comments, so a file that
// JSON.parse rejects is refused, untouched, and the agent is skipped with the
// reason. Messages carry the path only, never file contents.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { isRecord } from '../../../system/contract/event'
import type { JsonFile } from '../../../resources/install-plan/files'

export const NOT_PLAIN_JSON = 'is not plain JSON (comments and trailing commas are not supported); left untouched'

/** Missing is fine; anything JSON.parse rejects, or a value that is not an object, throws and nothing is written. */
export function readPlainJsonObject(path: string): JsonFile {
  if (!existsSync(path)) return { exists: false }
  const text = readFileSync(path, 'utf8')
  let value: unknown
  try {
    value = text.trim() === '' ? {} : JSON.parse(text)
  } catch {
    throw new Error(`${path} ${NOT_PLAIN_JSON}`)
  }
  if (!isRecord(value)) throw new Error(`${path} does not hold a JSON object; left untouched`)
  return { exists: true, value, text, mode: statSync(path).mode & 0o777 }
}

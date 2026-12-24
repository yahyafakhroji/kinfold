// File handling for files the user owns. A JSON file that fails to parse is an
// error and stays untouched; writes go to a temp file in the same directory
// and are renamed over the target, so a crash never leaves half a file; the
// first change to a file is preceded by a 0600 backup of the original. Messages
// carry paths and counts only, never file contents.

import { chmodSync, copyFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { isRecord } from '../../system/contract/event'
import { errorMessage } from '../../system/errors'
import { writeFileAtomic } from '../../system/fs/atomic'
import type { Action } from './action'

export { writeFileAtomic }

export const BACKUP_INFIX = '.kinfold-backup-'
/** What the pre-rename version wrote; still found and cleaned, never written. */
const LEGACY_BACKUP_INFIX = '.sam-backup-'
const BACKUP_MODE = 0o600

/** A parsed JSON object, as an agent's config file holds it. */
export type Settings = Readonly<Record<string, unknown>>

export type JsonFile =
  | { exists: false }
  | { exists: true; value: Readonly<Record<string, unknown>>; text: string; mode: number }

/** Missing is fine; unparseable or not an object throws, and nothing is written. */
export function readJsonObject(path: string): JsonFile {
  if (!existsSync(path)) return { exists: false }
  const text = readFileSync(path, 'utf8')
  let value: unknown
  try {
    value = text.trim() === '' ? {} : JSON.parse(text)
  } catch {
    throw new Error(`${path} is not valid JSON; leaving it untouched`)
  }
  if (!isRecord(value)) throw new Error(`${path} does not hold a JSON object; leaving it untouched`)
  return { exists: true, value, text, mode: statSync(path).mode & 0o777 }
}

/** Two-space JSON, keeping whether the original ended with a newline (a new file gets one). */
export function serializeJson(value: unknown, original: string | null): string {
  const body = JSON.stringify(value, null, 2)
  return original === null || original.endsWith('\n') ? `${body}\n` : body
}

/** A plan for one config file, or none and a line with the reason when that file cannot be read: one broken file costs its own part only. */
export function planOrSkip(say: (line: string) => void, line: (reason: string) => string, plan: () => Action[]): Action[] {
  try {
    return plan()
  } catch (error: unknown) {
    say(line(errorMessage(error)))
    return []
  }
}

/** How a text file is stored on disk: UTF-8, or UTF-16LE with a byte-order mark (the form schtasks /XML accepts). */
export type TextEncoding = 'utf8' | 'utf16le'

const UTF16LE_BOM = [0xff, 0xfe] as const

/**
 * Bytes as text: UTF-16LE when they start with its byte-order mark, else
 * UTF-8. Either way a leading BOM stays in the text as U+FEFF, so a file and
 * the content written to it compare equal whichever encoding holds it.
 */
export function decodeText(bytes: Uint8Array): string {
  const isUtf16 = bytes.length >= 2 && bytes[0] === UTF16LE_BOM[0] && bytes[1] === UTF16LE_BOM[1]
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(isUtf16 ? 'utf16le' : 'utf8')
}

/** Text as the bytes a file in that encoding holds; a leading U+FEFF becomes that encoding's BOM. */
export function encodeText(content: string, encoding: TextEncoding): Uint8Array {
  return Buffer.from(content, encoding)
}

export function readTextOrNull(path: string): string | null {
  return existsSync(path) ? decodeText(readFileSync(path)) : null
}

/** 20261025T101500Z */
export function backupStamp(now: number): string {
  return new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
}

export function existingBackups(path: string): string[] {
  const dir = dirname(path)
  if (!existsSync(dir)) return []
  const prefixes = [BACKUP_INFIX, LEGACY_BACKUP_INFIX].map((infix) => `${basename(path)}${infix}`)
  return readdirSync(dir).filter((name) => prefixes.some((prefix) => name.startsWith(prefix))).map((name) => join(dir, name))
}

/** The backup path the first change would write, or null when a backup already exists or there is no original. */
export function plannedBackup(path: string, now: number): string | null {
  if (!existsSync(path) || existingBackups(path).length > 0) return null
  return `${path}${BACKUP_INFIX}${backupStamp(now)}`
}

export function writeBackup(from: string, to: string): void {
  copyFileSync(from, to)
  chmodSync(to, BACKUP_MODE)
}

/**
 * The text an uninstall writes. When what is left equals the backup taken
 * before our first change, the backup's own bytes go back, so a user's
 * formatting survives an install and uninstall even though a merge
 * re-serialises the file; otherwise the value is serialised as the merge does.
 * `comparable` drops what a merge leaves behind that says nothing of the user's.
 */
export function uninstallText(path: string, value: Settings, current: string, comparable: (value: Settings) => Settings = (same) => same): string {
  const left = JSON.stringify(comparable(value))
  for (const backup of existingBackups(path).sort()) {
    try {
      const text = readFileSync(backup, 'utf8')
      const parsed: unknown = text.trim() === '' ? {} : JSON.parse(text)
      if (isRecord(parsed) && JSON.stringify(comparable(parsed)) === left) return text
    } catch {
      // A backup that no longer parses is not a guide to the original bytes.
    }
  }
  return serializeJson(value, current)
}

function lineCount(text: string): number {
  return text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
}

/** "create (4 lines)", "replace (12 -> 14 lines)" or null when nothing changes. */
export function describeTextChange(before: string | null, after: string): string | null {
  if (before === after) return null
  return before === null ? `create (${lineCount(after)} lines)` : `replace (${lineCount(before)} -> ${lineCount(after)} lines)`
}

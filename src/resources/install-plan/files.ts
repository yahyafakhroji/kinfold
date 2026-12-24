// File handling for files the user owns. A JSON file that fails to parse is an
// error and stays untouched; writes go to a temp file in the same directory
// and are renamed over the target, so a crash never leaves half a file; a file
// that is a link (a dotfiles folder) is written where the link leads; the first
// change to a file is preceded by a 0600 backup of the original. Messages
// carry paths and counts only, never file contents.

import { accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { isRecord } from '../../system/contract/event'
import { errorMessage } from '../../system/errors'
import { writeFileAtomic } from '../../system/fs/atomic'
import type { Action } from './action'

export { writeFileAtomic }

export const BACKUP_INFIX = '.kinfold-backup-'
/** What the pre-rename version wrote; still found and cleaned, never written. */
const LEGACY_BACKUP_INFIX = '.sam-backup-'
const BACKUP_MODE = 0o600

/** Links followed for one file before it counts as leading back to itself; the kernel's own limit is 40 or less. */
const MAX_LINKS = 40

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

/** Whether the file itself is a link; a link among the folders above it does not count. */
export function isLinked(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

/** Where a link leads, through every link after it, whether or not a file is there yet; null when it leads back to itself. */
function linkEnd(path: string): string | null {
  let at = path
  for (let followed = 0; followed < MAX_LINKS; followed += 1) {
    if (!isLinked(at)) return at
    // A relative link counts from the real folder it sits in, which a linked folder above it can move.
    const dir = existsSync(dirname(at)) ? realpathSync(dirname(at)) : dirname(at)
    at = resolve(dir, readlinkSync(at))
  }
  return null
}

/**
 * The file a write must land on: a file that is a link (a dotfiles folder) is
 * written through it, so the link survives the rename, and one that leads to
 * no file yet gets that file. Only the file's own link is followed: a linked
 * folder above it is the same file under either name, and the plan names the
 * path the person knows.
 */
export function writeTarget(path: string): string {
  if (!isLinked(path)) return path
  const target = linkEnd(path)
  if (target === null) return path
  if (existsSync(target)) return realpathSync(target)
  return existsSync(dirname(target)) ? target : path
}

/** Throws when `path` is a link no write can go through, so a planner skips its agent before anything is changed. */
export function requireWritableLink(path: string): void {
  if (!isLinked(path)) return
  const target = linkEnd(path)
  if (target === null) throw new Error(`${path} is a link that leads back to itself; leaving it untouched`)
  if (!existsSync(dirname(target))) throw new Error(`${path} is a link to ${target}, whose folder does not exist; leaving it untouched`)
  try {
    accessSync(dirname(target), constants.W_OK)
  } catch {
    throw new Error(`${path} is a link to ${target}, which cannot be written; leaving it untouched`)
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

// Where the sqlite3mc library lives: <dataDir>/lib, next to vec0. Each
// build is a file named by its own hash, and lib/sqlite3mc.json names the
// current one with its sha256 and the source zip's. The installer writes the
// library first and replaces the manifest atomically, so a reader sees the old
// build or the new one, never a library with a hash that does not match. The
// hash check catches a truncated or swapped file. A compiled program also
// checks the manifest's hash against the one built into it, since whoever can
// write the data dir can write the manifest too, and a macOS release runs with
// library validation off (tools/entitlements.plist). KINFOLD_SQLITE3MC_LIB points tests at another build,
// unchecked, and is read only under NODE_ENV=test (as `bun test` sets it): the
// library is handed the database key on every open, so no variable in a
// production environment may choose it.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { envName, readEnv } from '../../system/env-names'
import { writeFileAtomic } from '../../system/fs/atomic'
import { currentPlatform } from '../../system/platform/platform'
import { embeddedAssets } from '../../system/runtime/embedded'
import { DATA_DIR_MODE, DATA_FILE_MODE } from '../store/data-dir'
import { sqlite3mcLibraryExtension } from './release'
import { SqliteError } from './types'

export const SQLITE3MC_LIB_ENV = envName('SQLITE3MC_LIB')
export const LIB_DIR = 'lib'
export const MANIFEST_FILE = 'sqlite3mc.json'

/** Fixed, with no hashes in it: a mismatch is a build problem, not something a user can inspect. */
export const EMBEDDED_LIBRARY_SHA_MISMATCH = 'the embedded sqlite3mc build does not match its recorded sha256; nothing was written'

export interface LibraryManifest {
  /** A file name in lib/, never a path. */
  file: string
  sha256: string
  /** The amalgamation zip it was built from; a different pin means a rebuild. */
  sourceSha256: string
}

const HEX64 = /^[0-9a-f]{64}$/
const FILE_NAME = /^libsqlite3mc-[0-9a-f]{16}\.(dylib|so|dll)$/

export function libDir(dataDir: string): string {
  return join(dataDir, LIB_DIR)
}

export function manifestPath(dataDir: string): string {
  return join(libDir(dataDir), MANIFEST_FILE)
}

/** The file name for a build with this hash on this platform, or null where there is no build. */
export function libraryFileName(sha256: string, platform: string = currentPlatform().node): string | null {
  const extension = sqlite3mcLibraryExtension(platform)
  return extension === null ? null : `libsqlite3mc-${sha256.slice(0, 16)}.${extension}`
}

/** The manifest when it parses and names a plausible file; null otherwise. */
export function readManifest(dataDir: string): LibraryManifest | null {
  let value: unknown
  try {
    value = JSON.parse(readFileSync(manifestPath(dataDir), 'utf8'))
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const { file, sha256, sourceSha256 } = value as Record<string, unknown>
  if (typeof file !== 'string' || !FILE_NAME.test(file)) return null
  if (typeof sha256 !== 'string' || !HEX64.test(sha256) || typeof sourceSha256 !== 'string' || !HEX64.test(sourceSha256)) return null
  return { file, sha256, sourceSha256 }
}

export function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** The manifest names this exact build, from this exact source; what an embedded program checks. */
export function hasLibraryBuild(dataDir: string, sha256: string, sourceSha256: string): boolean {
  const result = checkLibrary(dataDir)
  return result.ok && result.manifest.sha256 === sha256 && result.manifest.sourceSha256 === sourceSha256
}

/**
 * A build a running process still holds cannot be unlinked on Windows; it is
 * left for the next install, which retries, and only costs disk space until
 * then. The log line carries the file name, never its path or contents.
 */
function removeLibraryBuildQuietly(path: string, log?: (line: string) => void): void {
  try {
    rmSync(path, { force: true })
  } catch {
    log?.(`database library: kept ${basename(path)}; it is still in use, and the next install removes it`)
  }
}

/**
 * Writes a build that came with the program into the lib dir. The bytes are
 * checked against the recorded hash before that dir is touched, the build lands
 * under the same hash name a local build uses, and the manifest is swapped
 * atomically after it, so no reader ever sees a manifest naming a file that is
 * not there. Older builds go only once the manifest no longer names them.
 */
export function installLibraryBuild(dir: string, bytes: Uint8Array, sha256: string, sourceSha256: string, platform: string = currentPlatform().node, log?: (line: string) => void): void {
  if (sha256Bytes(bytes) !== sha256) throw new Error(EMBEDDED_LIBRARY_SHA_MISMATCH)
  const file = libraryFileName(sha256, platform)
  if (file === null) throw new Error(`no sqlite3mc build for ${platform}`)
  mkdirSync(dir, { recursive: true, mode: DATA_DIR_MODE })
  writeFileAtomic(join(dir, file), bytes, DATA_FILE_MODE)
  const manifest: LibraryManifest = { file, sha256, sourceSha256 }
  writeFileAtomic(join(dir, MANIFEST_FILE), `${JSON.stringify(manifest)}\n`, DATA_FILE_MODE)
  for (const name of readdirSync(dir)) if (name.startsWith('libsqlite3mc') && name !== file) removeLibraryBuildQuietly(join(dir, name), log)
}

export function libraryMismatch(dir: string): string {
  return `the sqlite3mc library in ${dir} does not match this Kinfold; run kinfold install`
}

/** The hash of the sqlite3mc build this program carries; null in a checkout run, which uses the local build. */
export function embeddedLibrarySha256(): string | null {
  return embeddedAssets()?.sqlite3mc.sha256 ?? null
}

/**
 * The library the manifest names, when it exists and matches its hash; else a
 * reason. With `expected`, the hash built into this program, the manifest must
 * name that build too: the manifest sits in the data folder, so anyone who can
 * swap the library can rewrite it, but not the program's own copy of the hash.
 */
export function checkLibrary(dataDir: string, expected: string | null = null): { ok: true; path: string; manifest: LibraryManifest } | { ok: false; reason: string } {
  const manifest = readManifest(dataDir)
  if (manifest === null) return { ok: false, reason: 'sqlite3mc library is not installed; run kinfold install' }
  if (expected !== null && manifest.sha256 !== expected) return { ok: false, reason: libraryMismatch(libDir(dataDir)) }
  const path = join(libDir(dataDir), manifest.file)
  if (!existsSync(path)) return { ok: false, reason: 'sqlite3mc library named by the manifest is missing; run kinfold install' }
  if (sha256File(path) !== manifest.sha256) return { ok: false, reason: 'sqlite3mc library does not match its recorded hash; run kinfold install' }
  return { ok: true, path, manifest }
}

const checked = new Map<string, string>()

/** A worker thread is handed only the override, so the process's own NODE_ENV counts as well as the environment's. */
function underTest(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.NODE_ENV === 'test' || process.env.NODE_ENV === 'test'
}

/**
 * The library for a DB file inside a data dir: under test the env override,
 * else the manifest's build, checked once per process. Outside tests a set
 * override is ignored, and named (never its value) if the lookup then fails.
 */
export function libraryFor(dbPath: string, env: Readonly<Record<string, string | undefined>> = process.env, isTest: boolean = underTest(env), expected: string | null = embeddedLibrarySha256()): string {
  const override = readEnv(env, 'SQLITE3MC_LIB')
  const overridden = override !== undefined && override !== ''
  if (overridden && isTest) {
    if (!existsSync(override)) throw new SqliteError(`${SQLITE3MC_LIB_ENV} names a missing file`, 'SQLITE_CANTOPEN', 14, 'library')
    return override
  }
  const dataDir = dirname(dbPath)
  const known = checked.get(dataDir)
  if (known !== undefined) return known
  const result = checkLibrary(dataDir, expected)
  if (!result.ok && overridden) throw new SqliteError(`${result.reason} (${SQLITE3MC_LIB_ENV} is set but is read only under NODE_ENV=test)`, 'SQLITE_CANTOPEN', 14, 'library')
  if (!result.ok) throw new SqliteError(result.reason, 'SQLITE_CANTOPEN', 14, 'library')
  checked.set(dataDir, result.path)
  return result.path
}

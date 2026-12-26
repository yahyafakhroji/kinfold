// Tests open databases through the same sqlite3mc build the daemon uses.
// `bun tools/build-sqlite3mc.ts` puts it in .cache/sqlite3mc/.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readEnv } from '../../../system/env-names'
import { currentPlatform } from '../../../system/platform/platform'
import { openWithLibrary } from '../../sqlite/driver'
import { SQLITE3MC_LIB_ENV } from '../../sqlite/library'
import { sqlite3mcLibraryExtension } from '../../sqlite/release'
import type { Database } from '../../sqlite/types'
import { MIGRATIONS } from '../../store/schema'

export const TEST_LIBRARY_DIR = join(import.meta.dir, '..', '..', '..', '..', '.cache', 'sqlite3mc')

export function testLibraryPath(): string {
  const override = readEnv(process.env, 'SQLITE3MC_LIB')
  if (override !== undefined && override !== '') return override
  const path = join(TEST_LIBRARY_DIR, `libsqlite3mc.${sqlite3mcLibraryExtension(currentPlatform().node) ?? 'missing'}`)
  if (!existsSync(path)) throw new Error(`no sqlite3mc build at ${path}; run: bun tools/build-sqlite3mc.ts`)
  return path
}

export function openTestDatabase(path: string, options: { readonly?: boolean } = {}): Database {
  return openWithLibrary(testLibraryPath(), path, options)
}

/**
 * Brings an empty database to schema `version`, for a test that starts from an old store. In one transaction, because
 * outside one every statement is flushed to disk by itself: about 1.8 s against 0.06 s for 15 migrations with full
 * flushes on a Mac, and more than 20 s on a slow Windows runner.
 */
export function runMigrations(db: Database, version: number): void {
  db.transaction(() => {
    for (const sql of MIGRATIONS.slice(0, version)) db.run(sql)
  })()
}

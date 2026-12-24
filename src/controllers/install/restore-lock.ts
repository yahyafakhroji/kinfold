// restore.lock: one restore at a time in a data folder, whether the daemon or
// the command line runs it, since both stage the backup's snapshot in
// restore-staging/. Whoever holds it owns that folder, so what is there while
// nobody does was left by a restore that was killed.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { discardStaged, stagingDir } from '../../resources/backup/restore'
import { maintenancePath } from '../../resources/sqlite/open'
import { DB_FILE } from '../../resources/store/data-dir'
import { type UpdateLock, acquireLock, lockHolder } from '../update/lock'

export const RESTORE_LOCK_FILE = 'restore.lock'

/** The lock, or null while another live process restores. */
export function acquireRestoreLock(dataDir: string): UpdateLock | null {
  return acquireLock(dataDir, RESTORE_LOCK_FILE)
}

export function restoreLockedText(dataDir: string): string {
  const holder = lockHolder(dataDir, RESTORE_LOCK_FILE)
  return `another kinfold restore is running${holder === null ? '' : ` (pid ${holder})`}; wait for it to finish, then restore again. Nothing was changed`
}

/**
 * Removes the snapshot a killed restore had staged; it is readable memory when
 * the backup was plaintext. True when there was one to remove. A restore that
 * is running keeps its folder, and so does one cut short after its marker was
 * written: `kinfold key resume` reads there how far it got.
 */
export function sweepStaged(dataDir: string): boolean {
  if (!existsSync(stagingDir(dataDir))) return false
  const lock = acquireRestoreLock(dataDir)
  if (lock === null) return false
  try {
    if (existsSync(maintenancePath(join(dataDir, DB_FILE)))) return false
    discardStaged(dataDir)
    return true
  } finally {
    lock.release()
  }
}

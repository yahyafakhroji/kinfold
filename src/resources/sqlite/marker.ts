// Creating the maintenance marker (open.ts names it). It is the journal of the
// one run that may change memory.db, and that run's only record: a second run
// must never write over it.

import { closeSync, openSync, rmSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { errorCode } from '../../system/errors'
import { diskSync, syncDirectoryIfPossible } from '../../system/fs/atomic'
import { DATA_FILE_MODE } from '../store/data-dir'
import { maintenancePath } from './open'

/** False, with nothing written, when a marker is there already, however lately it appeared. */
export function createMaintenanceMarker(dbPath: string, entry: object): boolean {
  const marker = maintenancePath(dbPath)
  let fd: number
  try {
    fd = openSync(marker, 'wx', DATA_FILE_MODE)
  } catch (error: unknown) {
    if (errorCode(error) === 'EEXIST') return false
    throw error
  }
  try {
    writeSync(fd, `${JSON.stringify(entry)}\n`)
    // On disk before a key or the store changes: after a power loss kinfold key resume has only this to go by.
    diskSync.fsync(fd)
  } catch (error: unknown) {
    closeSync(fd)
    rmSync(marker, { force: true })
    throw error
  }
  closeSync(fd)
  syncDirectoryIfPossible(dirname(marker))
  return true
}

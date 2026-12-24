// The restore's entry in the maintenance marker. The marker keeps hooks and
// MCP servers off memory.db while it is there (src/resources/sqlite/open.ts), and its
// content is the journal `kinfold key resume` reads to finish or undo a run
// that was killed. It names states and choices only; a key never goes in it.

import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { isRecord } from '../../system/contract/event'
import { syncDirectoryIfPossible, writeFileAtomic } from '../../system/fs/atomic'
import { createMaintenanceMarker } from '../sqlite/marker'
import { maintenancePath } from '../sqlite/open'
import { DATA_FILE_MODE } from '../store/data-dir'
import { BackupError, type BackupManifest } from './archive'

/** How the store was held before the restore: none means there was no store yet. */
export type PreviousStore = 'none' | 'plain' | 'encrypted'

export interface RestoreJournal {
  op: 'restore'
  pid: number
  startedAt: number
  previous: PreviousStore
  /** Whether the restored store is encrypted, so its key travels through db-key-next. */
  encrypted: boolean
  /** The store that was here holds memory and is kept beside the restored one. */
  keepPrevious: boolean
  /** The backup's choices to apply once the store is in place. */
  settings: BackupManifest['settings']
  /** The run gave up with the marker left for `kinfold key resume`; its pid no longer means "still running". */
  abandoned?: boolean
}

/** The name too, before the run's next step: after a power loss the journal must not be older than what the files and keys show. */
function writeJournal(dbPath: string, journal: RestoreJournal | UndoJournal): void {
  const marker = maintenancePath(dbPath)
  writeFileAtomic(marker, `${JSON.stringify(journal)}\n`, DATA_FILE_MODE)
  syncDirectoryIfPossible(dirname(marker))
}

/** The run's first entry: refuses, with nothing written, when another run's marker appeared since the checks. */
export function startJournal(dbPath: string, journal: RestoreJournal | UndoJournal): void {
  if (!createMaintenanceMarker(dbPath, journal)) throw new BackupError('busy', 'another kinfold run began changing memory.db a moment ago. Nothing was changed; wait for it to finish, then run this again')
}

export function writeRestoreJournal(dbPath: string, journal: RestoreJournal): void {
  writeJournal(dbPath, journal)
}

/** The marker's content when it is a restore's; null for a missing or unreadable marker and for any other operation. */
export function readRestoreJournal(dbPath: string): RestoreJournal | null {
  try {
    const value: unknown = JSON.parse(readFileSync(maintenancePath(dbPath), 'utf8'))
    if (!isRecord(value) || value.op !== 'restore' || typeof value.pid !== 'number') return null
    const { previous, encrypted, keepPrevious, settings } = value
    if (previous !== 'none' && previous !== 'plain' && previous !== 'encrypted') return null
    if (typeof encrypted !== 'boolean' || typeof keepPrevious !== 'boolean') return null
    const updateCheck = isRecord(settings) && typeof settings.updateCheck === 'boolean' ? { updateCheck: settings.updateCheck } : {}
    const autoUpdate = isRecord(settings) && typeof settings.autoUpdate === 'boolean' ? { autoUpdate: settings.autoUpdate } : {}
    return {
      op: 'restore',
      pid: value.pid,
      startedAt: Number(value.startedAt ?? 0),
      previous,
      encrypted,
      keepPrevious,
      settings: { ...updateCheck, ...autoUpdate },
      ...(value.abandoned === true ? { abandoned: true } : {}),
    }
  } catch {
    return null
  }
}

/** How a store is held: with a key in the key store, or as plaintext. */
export type StoreKind = 'plain' | 'encrypted'

/** The entry of `kinfold restore --undo`, which makes the kept store and the store in use change places. */
export interface UndoJournal {
  op: 'restore-undo'
  pid: number
  startedAt: number
  /** The store that was in use when the run began. */
  current: StoreKind
  /** The store a restore had kept. */
  kept: StoreKind
  /** Set once the kept store is under memory.db: from here the run can only be finished. */
  phase?: 'swapped'
  /** The run gave up with the marker left for `kinfold key resume`; its pid no longer means "still running". */
  abandoned?: boolean
}

export function writeUndoJournal(dbPath: string, journal: UndoJournal): void {
  writeJournal(dbPath, journal)
}

const isKind = (value: unknown): value is StoreKind => value === 'plain' || value === 'encrypted'

/** The marker's content when it is an undo's; null for a missing or unreadable marker and for any other operation. */
export function readUndoJournal(dbPath: string): UndoJournal | null {
  try {
    const value: unknown = JSON.parse(readFileSync(maintenancePath(dbPath), 'utf8'))
    if (!isRecord(value) || value.op !== 'restore-undo' || typeof value.pid !== 'number') return null
    if (!isKind(value.current) || !isKind(value.kept)) return null
    return {
      op: 'restore-undo',
      pid: value.pid,
      startedAt: Number(value.startedAt ?? 0),
      current: value.current,
      kept: value.kept,
      ...(value.phase === 'swapped' ? { phase: 'swapped' as const } : {}),
      ...(value.abandoned === true ? { abandoned: true } : {}),
    }
  } catch {
    return null
  }
}

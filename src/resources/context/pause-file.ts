// pause.json in the data folder: while it is there, agents on this computer
// save nothing and are given nothing. `kinfold pause` and the dashboard write
// it; the hook and the long-lived plugins read it before each event, so it
// works with the daemon stopped. Agents can still search when asked to.
// Being there is what counts: a file that cannot be read or understood is a
// pause with no end, because someone asked for nothing to be saved.
// Node builtins only, so the hook and the plugins can both load it.

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const PAUSE_FILE = 'pause.json'
export const MAX_PAUSE_MS = 30 * 86_400_000

export interface Pause {
  /** When it ends by itself; null means not before someone resumes. */
  until: number | null
}

const NO_END: Pause = { until: null }
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function stored(dataDir: string): Pause | null {
  const path = join(dataDir, PAUSE_FILE)
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const until = typeof value === 'object' && value !== null ? (value as { until?: unknown }).until : null
    return typeof until === 'number' && until > 0 ? { until } : NO_END
  } catch {
    // Only a file that is there pauses: a data folder that cannot be read has its own errors to report.
    return existsSync(path) ? NO_END : null
  }
}

/** The pause in force now; null when there is none or its time is up. */
export function readPause(dataDir: string, now: number = Date.now()): Pause | null {
  const pause = stored(dataDir)
  return pause === null || (pause.until !== null && pause.until <= now) ? null : pause
}

/** Written whole and renamed into place, so a hook never reads half a file. */
export function writePause(dataDir: string, until: number | null): void {
  const path = join(dataDir, PAUSE_FILE)
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify({ until })}\n`, { mode: 0o600 })
  renameSync(temp, path)
}

/** Ends the pause; false when none was in force. */
export function clearPause(dataDir: string, now: number = Date.now()): boolean {
  const wasPaused = readPause(dataDir, now) !== null
  rmSync(join(dataDir, PAUSE_FILE), { recursive: true, force: true })
  return wasPaused
}

const two = (value: number): string => String(value).padStart(2, '0')

/** "until 14:30", "until 6 Jan 09:00", or "until you resume". */
export function pauseEnd(pause: Pause, now: number = Date.now()): string {
  if (pause.until === null) return 'until you resume'
  const end = new Date(pause.until)
  const clock = `${two(end.getHours())}:${two(end.getMinutes())}`
  return end.toDateString() === new Date(now).toDateString() ? `until ${clock}` : `until ${end.getDate()} ${MONTHS[end.getMonth()]} ${clock}`
}

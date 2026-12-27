// GET and PUT /data/pause: the dashboard's switch over pause.json, the file
// `kinfold pause` writes. On a central device this answers for the device.

import { MAX_PAUSE_MS, clearPause, readPause, writePause } from '../../resources/context/pause-file'
import type { Parsed } from '../../resources/context/types'

const MINUTE_MS = 60_000

export interface PauseView {
  paused: boolean
  /** When it ends by itself; null when it does not, or when nothing is paused. */
  until: number | null
}

export type PauseChange = { paused: false } | { paused: true; minutes: number | null }

export interface PauseHandlers {
  pause: () => PauseView
  putPause: (change: PauseChange) => PauseView
}

export function parsePauseChange(body: unknown): Parsed<PauseChange> {
  const usage = `body must be {"paused": boolean}, with "minutes" from 1 to ${MAX_PAUSE_MS / MINUTE_MS} to end a pause by itself`
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { ok: false, error: usage }
  const { paused, minutes, ...rest } = body as { paused?: unknown; minutes?: unknown }
  if (typeof paused !== 'boolean' || Object.keys(rest).length > 0) return { ok: false, error: usage }
  if (minutes === undefined) return { ok: true, value: paused ? { paused, minutes: null } : { paused } }
  const usable = paused && typeof minutes === 'number' && Number.isInteger(minutes) && minutes > 0 && minutes * MINUTE_MS <= MAX_PAUSE_MS
  return usable ? { ok: true, value: { paused, minutes } } : { ok: false, error: usage }
}

export function pauseHandlers(dataDir: string, now: () => number, log: (line: string) => void): PauseHandlers {
  const view = (): PauseView => {
    const pause = readPause(dataDir, now())
    return { paused: pause !== null, until: pause?.until ?? null }
  }
  return {
    pause: view,
    putPause: (change) => {
      if (change.paused) writePause(dataDir, change.minutes === null ? null : now() + change.minutes * MINUTE_MS)
      else clearPause(dataDir, now())
      log(`pause ${change.paused ? `on minutes=${change.minutes ?? 'none'}` : 'off'}`)
      return view()
    },
  }
}

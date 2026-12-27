// `kinfold pause [--for <length>]` and `kinfold resume`. They write and remove
// pause.json themselves (src/resources/context/pause-file.ts), so they work
// with the daemon stopped, and on a central device they stop that device only.

import { existsSync } from 'node:fs'
import type { Parsed } from '../../resources/context/types'
import { MAX_PAUSE_MS, clearPause, pauseEnd, writePause } from '../../resources/context/pause-file'

export type PauseArgs = { command: 'pause'; forMs: number | null } | { command: 'resume' }

export interface PauseCliEnv {
  dataDir: string
  out: (line: string) => void
  now?: () => number
}

const PAUSE_USAGE = 'usage: kinfold pause [--for <length>], such as 30m, 2h or 1d; 30 days at most'
const RESUME_USAGE = 'usage: kinfold resume'
const UNIT_MS: Readonly<Record<string, number>> = { m: 60_000, h: 3_600_000, d: 86_400_000 }
const EXIT_OK = 0
const EXIT_FAILED = 1

/** `30m`, `2h`, `1d` in milliseconds; null for anything else, or more than 30 days. */
function lengthMs(value: string | undefined): number | null {
  const match = /^(\d{1,5})([mhd])$/.exec(value ?? '')
  const ms = match === null ? 0 : Number(match[1]) * UNIT_MS[match[2]!]!
  return ms > 0 && ms <= MAX_PAUSE_MS ? ms : null
}

/** Null when argv is neither. */
export function parsePauseArgs(argv: readonly string[]): Parsed<PauseArgs> | null {
  const [command, ...rest] = argv
  if (command === 'resume') return rest.length === 0 ? { ok: true, value: { command } } : { ok: false, error: RESUME_USAGE }
  if (command !== 'pause') return null
  if (rest.length === 0) return { ok: true, value: { command, forMs: null } }
  const [flag, value, ...more] = rest[0]!.startsWith('--for=') ? ['--for', rest[0]!.slice('--for='.length), ...rest.slice(1)] : rest
  const forMs = flag === '--for' && more.length === 0 ? lengthMs(value) : null
  return forMs === null ? { ok: false, error: PAUSE_USAGE } : { ok: true, value: { command, forMs } }
}

export function runPauseCommand(env: PauseCliEnv, args: PauseArgs): number {
  if (!existsSync(env.dataDir)) {
    env.out(`there is no Kinfold in ${env.dataDir} yet; run kinfold install first`)
    return EXIT_FAILED
  }
  const now = (env.now ?? Date.now)()
  if (args.command === 'resume') {
    env.out(clearPause(env.dataDir, now) ? 'resumed: agents on this computer save and recall again' : 'Kinfold is not paused')
    return EXIT_OK
  }
  const until = args.forMs === null ? null : now + args.forMs
  writePause(env.dataDir, until)
  env.out(`paused ${pauseEnd({ until }, now)}: agents on this computer save nothing and are given nothing`)
  env.out(`what you do meanwhile is never saved; to start again${until === null ? '' : ' sooner'}: kinfold resume`)
  return EXIT_OK
}

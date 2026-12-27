// Stops the background service's daemon for a command that needs memory.db to
// itself, and starts it again. A daemon the service does not run is never
// stopped: the command refuses instead. The caller starts it in a `finally`,
// whatever happened in between. A run that was killed cannot do that, so the
// data folder says meanwhile that the daemon was stopped, and by which process:
// the next command that stops the daemon starts it again after, and
// `kinfold status` says it is still down.

import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type InstallEnv, errorMessage } from '../../../resources/install-plan/env'
import { DATA_FILE_MODE } from '../../../resources/store/data-dir'
import { pidAlive } from '../../update/lock'
import { waitForHealth, waitForStart } from '../daemon-client'
import { HEALTH_WAIT_MS } from '../plan'
import { managedServiceOf } from './control'

export const PAUSED_FILE = 'daemon-paused'

/** True when a command that has ended since left the daemon stopped. */
export function leftStopped(dataDir: string): boolean {
  try {
    const pid = Number(readFileSync(join(dataDir, PAUSED_FILE), 'utf8').trim())
    return !Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || !pidAlive(pid)
  } catch {
    return false
  }
}

/** The daemon still runs, so the command must not go on; the message says why. */
export class DaemonNotStopped extends Error {}

export interface PausedDaemon {
  /** False when the service was not running it, so there is nothing to start again. */
  restart: boolean
}

export async function startDaemon(env: InstallEnv, daemon: PausedDaemon): Promise<void> {
  const service = managedServiceOf(env)
  if (!daemon.restart || service === null) {
    env.out('daemon: it was not running as a service; start it when you are ready')
    return
  }
  try {
    await service.start()
  } catch (error: unknown) {
    env.out(`warning: the ${service.label} did not start (${errorMessage(error)})`)
  }
  // The OS has the service again; whether it answers yet is only reported.
  if (await service.isRunning()) rmSync(join(env.dataDir, PAUSED_FILE), { force: true })
  const started = await waitForStart(env, service)
  if (started.ok) env.out('daemon: started again')
  else if (started.reason === 'not-running') env.out(`warning: the ${service.label} stopped running before the daemon answered /health; see its log`)
  else env.out('warning: the daemon did not answer /health after the restart; it may still be opening a large store, so check kinfold status in a minute')
}

export async function stopDaemon(env: InstallEnv): Promise<PausedDaemon> {
  const service = managedServiceOf(env)
  const loaded = service !== null && (await service.isRunning())
  const restart = loaded || (service !== null && leftStopped(env.dataDir))
  if (loaded) {
    writeFileSync(join(env.dataDir, PAUSED_FILE), `${process.pid}\n`, { mode: DATA_FILE_MODE })
    try {
      await service.stop()
    } catch (error: unknown) {
      // bootout was already sent: unless the service is still up, put it back before refusing.
      const stillUp = await service.isRunning()
      if (!stillUp) await startDaemon(env, { restart: true })
      else rmSync(join(env.dataDir, PAUSED_FILE), { force: true })
      throw new DaemonNotStopped(`the ${service.label} did not stop (${errorMessage(error)}); ${stillUp ? 'it is still running' : 'it was started again'}; nothing was changed`)
    }
    env.out(`daemon: stopped the ${service.label}`)
  }
  if (!(await waitForHealth(env, false, HEALTH_WAIT_MS))) {
    if (loaded) await startDaemon(env, { restart: true })
    throw new DaemonNotStopped('a daemon still answers /health (one started by hand?); stop it and run this again')
  }
  return { restart }
}

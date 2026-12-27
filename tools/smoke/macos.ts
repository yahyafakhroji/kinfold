// macOS runs the daemon as a LaunchAgent and keeps the database key in the
// keychain. The driver's own expect run and sh observer shim work here. The
// kinfold command is checked from zsh, the shell Terminal opens.

import { posix } from 'node:path'
import { posixLeftovers, versionInNewShell } from './command'
import type { SmokePlatform } from './platform'

const LAUNCH_AGENT_LABEL = 'dev.kinfold.daemon'

/** The scheduler priority macOS clamps background work to; a normal process starts at 31. */
const BACKGROUND_PRIORITY = 4

/** The running job's pid in `launchctl print`, or null when it has none. */
export function launchdPid(text: string): number | null {
  const match = /^\s*pid = (\d+)$/m.exec(text)
  return match === null ? null : Number(match[1])
}

/** What is wrong with the priority `ps -o pri=` printed, or null. */
export function backgroundPriority(text: string): string | null {
  const priority = Number.parseInt(text.trim(), 10)
  if (!Number.isInteger(priority)) return "the daemon's priority could not be read"
  return priority <= BACKGROUND_PRIORITY ? `the daemon runs at background priority ${priority}, so macOS holds back its CPU and disk` : null
}

export const smokePlatform: SmokePlatform = {
  name: 'macos',
  programName: 'kinfold',
  keyStoreLabel: 'keychain',
  confirmsOwner: true,
  serviceLoaded(env) {
    const uid = process.getuid?.() ?? -1
    if (uid < 0) return true
    const result = Bun.spawnSync(['/bin/launchctl', 'print', `gui/${uid}/${LAUNCH_AGENT_LABEL}`], {
      env: { ...env },
      stdout: 'ignore',
      stderr: 'ignore',
    })
    return result.exitCode === 0
  },
  servicePriorityProblem(env) {
    const read = (argv: string[]): string => Bun.spawnSync(argv, { env: { ...env }, stdout: 'pipe', stderr: 'ignore' }).stdout.toString()
    const pid = launchdPid(read(['/bin/launchctl', 'print', `gui/${process.getuid?.() ?? -1}/${LAUNCH_AGENT_LABEL}`]))
    if (pid === null) return 'launchd names no pid for the daemon'
    return backgroundPriority(read(['/bin/ps', '-o', 'pri=', '-p', String(pid)]))
  },
  serviceFiles(home) {
    // macOS paths are POSIX; posix.join keeps the answer the same when the
    // shared tests run on Windows.
    return [posix.join(home, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`)]
  },
  // zsh is the shell a new Mac opens, whatever shell the runner's steps use.
  childEnv: () => ({ SHELL: '/bin/zsh' }),
  commandInNewShell: (world) => versionInNewShell(world, '/bin/zsh', '.zshrc'),
  commandLeftovers: (world) => posixLeftovers(world.home),
}

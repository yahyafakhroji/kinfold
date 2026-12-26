// Runs the installed program's MCP server in this process's place. The agent's
// stdin and stdout go straight to it, so this process reads none of the
// protocol and only passes on the signals and the exit code.

import { entryCommand } from '../../resources/install-plan/entry'
import { envName } from '../../system/env-names'

/** A program killed sooner than this never read the agent's first message, so another copy can still answer it. */
const START_MS = 2_000

const FORWARDED: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']

/**
 * The installed program's exit code, or null when it could not be started. macOS starts a program whose bytes no
 * longer match its signature and kills it at once, which counts as not started.
 */
export async function handOver(program: string, dataDir: string, env: Record<string, string | undefined> = process.env): Promise<number | null> {
  const { command, args } = entryCommand({ kind: 'program', binPath: program }, 'mcp', dataDir)
  let child: Bun.Subprocess
  try {
    child = Bun.spawn([command, ...args], { env: { ...env, [envName('MCP_HANDED_OVER')]: '1' }, stdio: ['inherit', 'inherit', 'inherit'] })
  } catch {
    return null
  }
  const startedAt = performance.now()
  let stopped = false
  const forward = (signal: NodeJS.Signals): void => {
    stopped = true
    child.kill(signal)
  }
  for (const signal of FORWARDED) process.on(signal, forward)
  try {
    const code = await child.exited
    return child.signalCode !== null && !stopped && performance.now() - startedAt < START_MS ? null : code
  } finally {
    for (const signal of FORWARDED) process.off(signal, forward)
  }
}

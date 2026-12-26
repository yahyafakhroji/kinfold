// Runs the installed program's MCP server in this process's place. The agent's
// stdin and stdout go straight to it, so this process reads none of the
// protocol and only passes on the signals and the exit code.

import { entryCommand } from '../../resources/install-plan/entry'
import { envName } from '../../system/env-names'

const FORWARDED: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']

/** The installed program's exit code, or null when it could not be started. */
export async function handOver(program: string, dataDir: string, env: Record<string, string | undefined> = process.env): Promise<number | null> {
  const { command, args } = entryCommand({ kind: 'program', binPath: program }, 'mcp', dataDir)
  let child: Bun.Subprocess
  try {
    child = Bun.spawn([command, ...args], { env: { ...env, [envName('MCP_HANDED_OVER')]: '1' }, stdio: ['inherit', 'inherit', 'inherit'] })
  } catch {
    return null
  }
  const forward = (signal: NodeJS.Signals): void => child.kill(signal)
  for (const signal of FORWARDED) process.on(signal, forward)
  try {
    return await child.exited
  } finally {
    for (const signal of FORWARDED) process.off(signal, forward)
  }
}

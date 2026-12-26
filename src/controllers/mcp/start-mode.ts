// What `kinfold mcp` does when it starts. The MCP Registry entry starts it from
// an npm copy, and on a Mac that copy cannot read an encrypted store: only the
// installed program may read its Keychain key. So any other copy hands over to
// the installed program, and a machine with neither a program nor a memory is
// told how to install one, where it used to read "No memory yet".

import { realpathSync } from 'node:fs'
import { unavailableOutcome } from './outcome'
import { TOOL_DEFINITIONS, type ToolCaller } from './tools'

export type StartMode = { kind: 'serve' } | { kind: 'hand-over'; program: string } | { kind: 'not-installed' }

export interface StartInput {
  compiled: boolean
  execPath: string
  /** installedProgramPath(dataDir, platform) */
  installed: string
  /** KINFOLD_MCP_HANDED_OVER is set: another copy already handed over to this one. */
  handedOver: boolean
  /** memory.db exists, or mcpToolCallerFor returned a caller. */
  hasMemory: boolean
}

const SERVE: StartMode = { kind: 'serve' }

function realPath(path: string): string | null {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

export function startMode(input: StartInput): StartMode {
  if (!input.compiled || input.handedOver) return SERVE
  const installed = realPath(input.installed)
  // A WSL distro on the Windows data folder has memory and no Linux program beside it: it serves, as it always has.
  if (installed === null) return input.hasMemory ? SERVE : { kind: 'not-installed' }
  return realPath(input.execPath) === installed ? SERVE : { kind: 'hand-over', program: input.installed }
}

export const NOT_INSTALLED_LINE = 'Kinfold is not installed on this machine, so there is no memory to read. Run `npx kinfold install` in a terminal, then start this agent again.'

/** Every tool's answer while nothing is installed; null for a tool this server does not have, as callTool answers. */
export const notInstalledCaller: ToolCaller = async (name) =>
  TOOL_DEFINITIONS.some((tool) => tool.name === name) ? unavailableOutcome('', NOT_INSTALLED_LINE) : null

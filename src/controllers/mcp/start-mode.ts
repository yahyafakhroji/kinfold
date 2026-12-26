// What `kinfold mcp` does when it starts. The MCP Registry entry starts it from
// an npm copy, and on a Mac that copy cannot read an encrypted store: only the
// installed program may read its Keychain key. So any other copy hands over to
// the installed program, and a machine with neither a program nor a memory is
// told how to install one, where it used to read "No memory yet".

import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DB_FILE } from '../../resources/store/data-dir'
import { openMemoryReader } from '../../resources/store/reader'
import { readWslLink, wslHomeDir } from '../wsl/link'
import { unavailableOutcome } from './outcome'
import { TOOL_DEFINITIONS, type ToolCaller } from './tools'

/** serve-copy: this is not the installed program and cannot hand over, so it reads what it can. */
export type StartMode = { kind: 'serve' } | { kind: 'serve-copy' } | { kind: 'hand-over'; program: string } | { kind: 'not-installed' }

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
  if (installed === null) return input.hasMemory ? { kind: 'serve-copy' } : { kind: 'not-installed' }
  return realPath(input.execPath) === installed ? SERVE : { kind: 'hand-over', program: input.installed }
}

export const NOT_INSTALLED_LINE = 'Kinfold is not installed on this machine, so there is no memory to read. Run `npx kinfold install` in a terminal, then start this agent again.'

export const UNREADABLE_LINE = 'Kinfold\'s memory is on this machine, but its installed program is missing or does not start, and this copy cannot read the memory. Run `npx kinfold install` in a terminal, then start this agent again.'

/** Answers every tool with `line`; null for a tool this server does not have, as callTool answers. */
const answerAll = (line: string): ToolCaller => async (name) =>
  TOOL_DEFINITIONS.some((tool) => tool.name === name) ? unavailableOutcome('', line) : null

export const notInstalledCaller: ToolCaller = answerAll(NOT_INSTALLED_LINE)

/** For serve-copy: the answer when memory.db is there and this copy cannot open it, as with an encrypted store on a Mac; else null. */
export function unreadableCallerFor(dataDir: string): ToolCaller | null {
  if (!existsSync(join(dataDir, DB_FILE))) return null
  const reader = openMemoryReader(dataDir)
  reader?.close()
  return reader === null ? answerAll(UNREADABLE_LINE) : null
}

/**
 * The Windows data folder a WSL distro is linked to. Install passes it to the agents it wires, but an MCP Registry
 * entry passes nothing, and a linked distro has no folder of its own to fall back on.
 */
export function linkedDataDir(input: { wsl: boolean; configured: boolean; dataDir: string; home: string }): string | null {
  if (!input.wsl || input.configured || existsSync(input.dataDir)) return null
  return readWslLink(wslHomeDir(input.home))?.dataDir ?? null
}

// The Grok Build app, which was Cursor until the end of November 2026, and
// cursor-agent: command hooks in ~/.cursor/hooks.json and the MCP server in
// ~/.cursor/mcp.json. The app kept both files, the event names and the payload
// fields, cursor_version among them (docs.grok.com/build/agents-window/hooks.md
// and mcp.md, read 2026-12-27), so the id stays `cursor` and stored rows keep
// their agent. Its bundle is now "Grok Build.app", with `cursor` and
// `grok-build` commands (Homebrew cask grok-build-app, renamed from cursor).
// The `grok` terminal program shares the name but is another program with its
// own hooks folder (~/.grok/hooks), so finding it does not count here. Built
// from the Cursor hooks docs (cursor.com/docs/agent/hooks, read 2026-10-25,
// rechecked 2026-10-26) and public captures; see src/plugins/adapters/cursor.ts.
// The server's file and its fields (mcpServers, type "stdio", command, args,
// env) are from the MCP docs (cursor.com/docs/mcp, read 2026-12-24).
// Cursor takes context at session start only, and ships no CLI login the
// observer could borrow.
// On Windows the command is written for PowerShell (agents/families/host-hooks.ts).
// The docs, checked 2026-11-14, confirm PowerShell for the desktop app only
// ("On Windows, the desktop app runs hook commands through PowerShell"); they
// don't say which shell cursor-agent uses there, and it gets the same form.

import { join } from 'node:path'
import type { Action } from '../../../resources/install-plan/action'
import { type InstallEnv, installPaths, noticeOf } from '../../../resources/install-plan/env'
import { existingBackups, planOrSkip } from '../../../resources/install-plan/files'
import { type JsonAgentFile, jsonAgentFileInstallActions, jsonAgentFileUninstallActions, mcpEntryText, stdioMcpEntry } from '../families/json-agent'
import { type McpEntrySpec, mcpEntryState } from '../families/mcp-entry'
import { readPlainJsonObject } from '../families/plain-json'
import { hostHookInstallActions, hostHookUninstallActions, hostWiringLine, hostWiringState } from '../host-wiring'
import { ACTS_HEADLESS, type AgentProfile, type Capabilities } from '../profile'

const CAPABILITIES: Capabilities = { capture: 'full', context: { sessionStart: true, prompt: false }, search: true, observer: false }

const mcpPath = (env: InstallEnv): string => join(installPaths(env).cursorDir, 'mcp.json')
const MCP: McpEntrySpec = { path: mcpPath, key: 'mcpServers', entry: stdioMcpEntry({ type: 'stdio' }) }
const MCP_FILE: JsonAgentFile = { path: mcpPath, mcp: MCP }

/** The entry in mcp.json; a file that can't be merged is left as it is, and the entry to add by hand is shown. */
function mcpInstallActions(env: InstallEnv): Action[] {
  const byHand = `add it under "${MCP.key}" there by hand: ${mcpEntryText(MCP, env, 'cursor')}`
  return planOrSkip(noticeOf(env), (reason) => `cursor: MCP server skipped; ${reason}; ${byHand}`, () => {
    readPlainJsonObject(mcpPath(env))
    return jsonAgentFileInstallActions(env, 'cursor', MCP_FILE)
  })
}

/** Our entry out; a file Kinfold made (no backup beside it) goes once it holds nothing else, and needs no backup of its own. */
function mcpUninstallActions(env: InstallEnv): Action[] {
  const created = existingBackups(mcpPath(env)).length === 0
  const planned = jsonAgentFileUninstallActions(env, 'cursor', created ? { ...MCP_FILE, removeWhenOnly: [] } : MCP_FILE)
  return planned.some((action) => action.kind === 'remove') ? planned.filter((action) => action.kind !== 'backup') : planned
}

export const CURSOR_PROFILE: AgentProfile = {
  id: 'cursor',
  name: 'Grok Build (Cursor)',
  observerLogin: { out: ACTS_HEADLESS },
  family: 'command-hooks',
  verification: 'live',
  capabilities: () => CAPABILITIES,
  limit: () => null,
  detection: { binaries: ['cursor-agent', 'cursor', 'grok-build'], bundles: ['Grok Build.app', 'Cursor.app'] },
  wiring: {
    install: async (env) => [...hostHookInstallActions(env, 'cursor'), ...mcpInstallActions(env)],
    uninstall: (env) => [...hostHookUninstallActions(env, 'cursor'), ...mcpUninstallActions(env)],
    state: (env) => hostWiringState(env, 'cursor'),
    line: (env) => `${hostWiringLine(env, 'cursor')}; MCP ${mcpEntryState(env, MCP, 'cursor')} in ${mcpPath(env)}`,
  },
  manualSteps: () => [],
}

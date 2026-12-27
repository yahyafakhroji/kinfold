// Grok CLI, the `grok` terminal program (Homebrew cask grok-build): hooks in a
// file of our own, ~/.grok/hooks/kinfold.json, and the MCP server in
// ~/.grok/config.toml, both under GROK_HOME when that is set. It shares a name
// with the Grok Build app (profiles/cursor.ts), which is another program with
// other files. Built from the docs at docs.grok.com and the public source
// (crates/codegen/xai-grok-hooks, xai-grok-config), read 2026-12-27; no live
// run yet:
//   every *.json in the hooks folder is read, and hooks there need no trust;
//   an entry is { type, command, timeout (s) }. Grok reads no `args`, and runs
//     a command with a space in it through `sh -c`;
//   what SessionStart and UserPromptSubmit hooks print is dropped, so no
//     context goes in by itself;
//   [mcp_servers.<name>] tables hold command, args and env, as Codex's do.
// Grok also runs the hooks in Claude Code's settings.json. Without their args
// those start a bare `kinfold`, which does nothing there (cli/kinfold.ts), and
// a Grok payload that does reach Claude Code's hook is left to this one
// (hook-specs.ts), so both can be wired and each event is recorded once.
// On Windows Grok runs a command through whichever of Git Bash, pwsh,
// PowerShell and cmd it finds, and no one string is quoted right for all of
// them, so Windows gets search only.

import { join } from 'node:path'
import { GROK_EVENTS, GROK_HOST } from '../../adapters/grok'
import type { Action } from '../../../resources/install-plan/action'
import { resolveAgentHome } from '../../../resources/install-plan/codex-home'
import { type InstallEnv, platformOf } from '../../../resources/install-plan/env'
import type { OsName } from '../../../system/platform/platform'
import { AGENT_HOOK_TIMEOUT_S, type AgentHome, type JsonAgentFile, jsonAgentFileInstallActions, jsonAgentWiring } from '../families/json-agent'
import type { WiringState } from '../families/json-hooks'
import { tomlMcpActions, tomlMcpState, tomlMcpUninstallActions } from '../families/toml-file'
import { type AgentProfile, type Capabilities, SHORT_WINDOWS_HOOKS_UNCHECKED } from '../profile'

const CAPABILITIES: Capabilities = { capture: 'full', context: { sessionStart: false, prompt: false }, search: true, observer: false }
const WINDOWS_CAPABILITIES: Capabilities = { ...CAPABILITIES, capture: 'none' }

const LIMIT = 'Grok drops what hooks print at session start and on a prompt, so no context is injected; what a subagent does is not recorded'
const WINDOWS_LIMIT = 'no hooks on Windows: Grok picks one of several shells there, and the hook command is not yet checked against them'

const onWindows = (os: OsName): boolean => os === 'windows'
const windowsEnv = (env: InstallEnv): boolean => onWindows(platformOf(env).os)

const GROK_HOME: AgentHome = {
  variable: 'GROK_HOME',
  resolve: (env) => resolveAgentHome('GROK_HOME', env.grokHomeEnv, join(env.homeDir, '.grok'), env.cwd),
  unset: (env) => ({ ...env, grokHomeEnv: undefined }),
}

/** An unusable GROK_HOME reads as the default; install skips Grok and status says why. */
function grokDir(env: InstallEnv): string {
  const home = GROK_HOME.resolve(env)
  return home.ok ? home.dir : join(env.homeDir, '.grok')
}

export const grokConfigPath = (env: InstallEnv): string => join(grokDir(env), 'config.toml')

export const GROK_HOOKS_FILE: JsonAgentFile = {
  path: (env) => join(grokDir(env), 'hooks', 'kinfold.json'),
  when: (env) => !windowsEnv(env),
  hooks: { shape: 'command', grouped: true, host: GROK_HOST, label: 'Grok hooks/kinfold.json', events: GROK_EVENTS, hooksKey: 'hooks', timeoutS: AGENT_HOOK_TIMEOUT_S },
  removeWhenOnly: [],
}

const HOOKS_WIRING = jsonAgentWiring(GROK_HOST, [GROK_HOOKS_FILE], GROK_HOME)

async function install(env: InstallEnv): Promise<Action[]> {
  const hooks = await HOOKS_WIRING.install(env)
  // The hooks' plan has already said why nothing is wired.
  return GROK_HOME.resolve(env).ok ? [...hooks, ...tomlMcpActions(env, grokConfigPath(env), GROK_HOST)] : hooks
}

/** Ours out of the folder GROK_HOME names and, when that is another one, out of the default too. */
function uninstall(env: InstallEnv): Action[] {
  const configs = new Map([env, GROK_HOME.unset(env)].map((each) => [grokConfigPath(each), each]))
  return [...HOOKS_WIRING.uninstall(env), ...[...configs].flatMap(([path, each]) => tomlMcpUninstallActions(each, path, GROK_HOST))]
}

function state(env: InstallEnv): WiringState | 'unknown' {
  if (!windowsEnv(env) || !GROK_HOME.resolve(env).ok) return HOOKS_WIRING.state(env)
  const mcp = tomlMcpState(env, grokConfigPath(env), GROK_HOST)
  return mcp === 'foreign' ? 'no' : mcp
}

function line(env: InstallEnv): string {
  if (!GROK_HOME.resolve(env).ok) return HOOKS_WIRING.line(env)
  const mcp = `MCP ${tomlMcpState(env, grokConfigPath(env), GROK_HOST)} in ${grokConfigPath(env)}`
  return windowsEnv(env) ? mcp : `${HOOKS_WIRING.line(env)}; ${mcp}`
}

export const GROK_PROFILE: AgentProfile = {
  id: GROK_HOST,
  name: 'Grok CLI',
  observerLogin: { out: 'its switches for turning tools off have not been tested with a live run' },
  family: 'command-hooks',
  verification: 'docs',
  capabilities: (os) => (onWindows(os) ? WINDOWS_CAPABILITIES : CAPABILITIES),
  limit: (os) => (onWindows(os) ? WINDOWS_LIMIT : LIMIT),
  shortLimit: (os) => (onWindows(os) ? SHORT_WINDOWS_HOOKS_UNCHECKED : "Hook output never reaches the agent, and a subagent's work is not recorded."),
  detection: { binaries: ['grok'] },
  wiring: { install, uninstall, state, line },
  manualSteps: () => [],
}

// Everything the installer touches outside its own code arrives in one
// InstallEnv value: the home and data dirs, the platform, the install mode
// (a checkout run through bun or an installed program), the command runner,
// the keychain command, the clock, HTTP and the prompts. Only
// src/controllers/cli/kinfold.ts builds the real one; tests build a temp home with fakes,
// so no test can reach ~/.claude, launchctl or the keychain.

import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { HOST_VERSIONS_FILE, LAUNCH_AGENT_LABEL, LEGACY_DATA_DIR_NAME, LEGACY_LAUNCH_AGENT_LABEL, LEGACY_PLUGIN_FILE_NAME, PLUGIN_FILE_NAME } from '../../system/names'
import { resolveCodexHome } from './codex-home'
import type { InstallMode } from './entry'
import type { CommandUi, DataDirAccess, DiskEncryptionCheck, ProgramFiles, Prompts, ServiceControl, TerminalIO } from './ports'
import type { CredentialProvider } from '../secrets/credentials'
import type { KeyStore } from '../secrets/key-store'
import type { SecurityRunner } from '../secrets/stores/keychain'
import type { KeychainApi } from '../secrets/stores/security-framework'
import type { OwnerCheck } from '../secrets/owner-check'
import type { BuildInput } from '../sqlite/build'
import type { CliObserverRunner } from '../observer/runners/cli-core'
import type { ObserverRunner, ObserverSettings } from '../observer/types'
import { type PlatformInfo, requireOs } from '../../system/platform/platform'

export interface CommandRequest {
  argv: readonly string[]
  timeoutMs?: number
}

export interface CommandResult {
  exitCode: number
  stdout: string
  /** True when the runner killed the command at its timeout. */
  timedOut?: boolean
}

/** Runs claude, opencode and launchctl. A binary that is not installed resolves with exit 127. */
export type CommandRunner = (request: CommandRequest) => Promise<CommandResult>

/** `timeout` is Bun's own: milliseconds without a byte before the request fails, 5 minutes when it is left out. */
export type HttpFetch = (url: string, init: RequestInit & { timeout?: number }) => Promise<Response>

export interface PromptIO {
  /** False when stdin is not a TTY: questions cannot be asked. */
  interactive: boolean
  ask(question: string): Promise<string>
  /** No echo. The answer goes to the caller only. */
  askSecret(question: string): Promise<string>
  /** All of stdin, for --credential-stdin. */
  readStdin(): Promise<string>
  /** False when stdout is a pipe or a file, so a secret printed there would not stay on a screen. */
  printsToTerminal?: boolean
  /** A line for the person that is no part of the command's output: it goes to stderr. */
  aside?(line: string): void
}

export type RunnerBuilder = (settings: ObserverSettings, credentials: CredentialProvider) => ObserverRunner

export interface InstallEnv {
  homeDir: string
  dataDir: string
  /** The folder this run would use without --data-dir; the installed one is looked for there too, since --data-dir replaces dataDir. */
  unflaggedDataDir?: string
  platform: NodeJS.Platform
  /** Linux under WSL; read through platformOf, which ignores it on other OSes. */
  wsl?: boolean
  /** The checkout or installed program every host entry runs (entry.ts). */
  mode: InstallMode
  /** The checkout whose src/ the plugin shim and legacy paths use; program installs keep it for those developer paths. */
  projectRoot: string
  /** Where duplicate project wiring is looked for. */
  cwd: string
  uid: number
  /** PATH for the daemon's LaunchAgent, so it finds `claude`. */
  pathEnv: string
  run: CommandRunner
  security: SecurityRunner
  /** The macOS Keychain calls: Security.framework in a compiled program, the `security` tool in a checkout run. */
  keychain: KeychainApi
  /** macOS: asks the person at the Mac to confirm it is them before a key command; other systems never call it. */
  ownerCheck: OwnerCheck
  now: () => number
  sleep: (ms: number) => Promise<void>
  fetch: HttpFetch
  /** Test seam: the keys a release may be signed with; default RELEASE_PUBLIC_KEYS. */
  releaseKeys?: readonly string[]
  io: PromptIO
  /** Raw-key terminal for the setup wizard; null unless stdin and stdout are both TTYs. */
  terminal: TerminalIO | null
  /** The questions for that terminal; default the clack renderer on stdin and stdout. Tests pass the key-driven one. */
  promptsFor?: (terminal: TerminalIO) => Prompts
  out: (line: string) => void
  /**
   * A line the person has to see or act on. On a terminal `out` goes to the
   * install log while the bar runs, and this prints above the bar; default `out`.
   */
  notice?: (line: string) => void
  /** What a command can draw beyond lines; set only on a terminal run (prompt/frame.ts), so undefined is the plain path. */
  ui?: CommandUi
  runnerFor: RunnerBuilder
  /** The only way the installer builds a codex-cli or opencode-cli runner (createCliRunner). */
  cliRunnerFor: (settings: ObserverSettings) => CliObserverRunner
  /** The CODEX_HOME the installer runs with; unset or empty means ~/.codex (codex-home.ts). */
  codexHomeEnv?: string
  /** COPILOT_HOME as the installer sees it; unset or empty means ~/.copilot (agents/profiles/copilot.ts). */
  copilotHomeEnv?: string
  /** JUNIE_HOME as the installer sees it; unset or empty means ~/.junie (agents/profiles/junie.ts). */
  junieHomeEnv?: string
  /** GEMINI_CLI_HOME as the installer sees it; unset or empty means the home folder, which holds .gemini (agents/profiles/gemini-cli.ts). */
  geminiCliHomeEnv?: string
  /** KIMI_CODE_HOME as the installer sees it; unset or empty means ~/.kimi-code (agents/profiles/kimi-code.ts). */
  kimiCodeHomeEnv?: string
  /** GROK_HOME as the installer sees it; unset or empty means ~/.grok (agents/profiles/grok.ts). */
  grokHomeEnv?: string
  /** XDG_CONFIG_HOME as the installer sees it; it moves ~/.config for the agents that follow it (xdgConfigDir below). */
  xdgConfigHomeEnv?: string
  /** OPENCODE_CONFIG_DIR as the installer sees it; it names OpenCode's config folder outright (opencodeConfigDir below). */
  opencodeConfigDirEnv?: string
  /** CLINE_MCP_SETTINGS_PATH as the installer sees it; unset or empty means the Cline CLI's default file (agents/profiles/cline.ts). */
  clineMcpSettingsPathEnv?: string
  /** process.arch; picks the pinned sqlite-vec build. Default: this process's. */
  arch?: string
  /** Test seam for the sqlite3mc compile (about 10 s); default src/resources/sqlite/build.ts. */
  buildSqlite3mc?: (input: BuildInput) => string
  /** Test seam for the migration's one data dir rename; default fs.renameSync. */
  renameDir?: (from: string, to: string) => void
  /** Where Codex.app and Cursor.app are looked for; default /Applications and ~/Applications. */
  applicationsDirs?: readonly string[]
  /** The background service; default serviceFor(env). null: this platform has none. Tests inject a fake. */
  service?: ServiceControl | null
  /** Whether 127.0.0.1:<port> can be bound; default binds it and lets go at once. A port our own daemon holds counts as free whatever this says. */
  portFree?: (port: number) => Promise<boolean>
  /** Test seam for the bin folder's fsync after the program rename; default fs.fsyncSync. */
  fsyncDir?: (fd: number) => void
  /** The installer's own environment variables, for the SAM_* deprecation checks; default none. Never printed. */
  envVars?: Readonly<Record<string, string | undefined>>
  /**
   * The key store every step of this run uses. Unset: the one key-store.json in dataDir names
   * (key-store-choice.ts). null: none, so credentials are not stored. install sets it once, before the questions.
   */
  keyStore?: KeyStore | null
  /** Set by install with keyStore null: "<label>: <reason>" per refused candidate, printed beside the plaintext line. */
  keyStoreRefusals?: readonly string[]
  /** The disk-encryption check status runs; default this platform's (disk/check.ts). Tests inject a stub. */
  diskCheck?: DiskEncryptionCheck
  /** The data dir access check install and status run; default this platform's (access/check.ts). Tests inject a stub. */
  dataDirAccess?: DataDirAccess
  /** How the program is put in place and its bin folder removed; default this platform's (program-files.ts). Tests inject a recorder. */
  programFiles?: ProgramFiles
}

export { LAUNCH_AGENT_LABEL, PLUGIN_FILE_NAME }

export interface InstallPaths {
  claudeDir: string
  claudeSettings: string
  opencodePluginsDir: string
  opencodePlugin: string
  legacyOpencodePlugin: string
  launchAgentsDir: string
  launchAgentPlist: string
  /** The plist an install under the old name left behind; migration removes it. */
  legacyLaunchAgentPlist: string
  pluginEntry: string
  logsDir: string
  logFile: string
  codexDir: string
  /** Codex reads $CODEX_HOME/hooks.json, else ~/.codex/hooks.json; an unusable CODEX_HOME falls back here and codexHomeProblem says why. */
  codexHooks: string
  cursorDir: string
  cursorHooks: string
  /** What `kinfold install` recorded about each host's version (adapters/host-version.ts). */
  hostVersionsFile: string
  /** The data dir under the old name; migration moves it. */
  legacyDataDir: string
}

/** Why Codex cannot be wired with the CODEX_HOME in effect; null when it can. */
export function codexHomeProblem(env: Pick<InstallEnv, 'homeDir' | 'cwd' | 'codexHomeEnv'>): string | null {
  const home = resolveCodexHome(env.codexHomeEnv, env.homeDir, env.cwd)
  return home.ok ? null : home.reason
}

/** The folder agents that follow XDG_CONFIG_HOME keep their config in. The variable counts only as an absolute path, as the XDG spec has it. */
export function xdgConfigDir(env: Pick<InstallEnv, 'homeDir'> & Partial<Pick<InstallEnv, 'xdgConfigHomeEnv'>>): string {
  const xdg = env.xdgConfigHomeEnv
  return xdg !== undefined && xdg !== '' && isAbsolute(xdg) ? xdg : join(env.homeDir, '.config')
}

/** The same env without XDG_CONFIG_HOME: where an install that did not see the variable wrote. */
export const withoutXdg = (env: InstallEnv): InstallEnv => ({ ...env, xdgConfigHomeEnv: undefined })

/** The folder a path leads to, links followed; its text when it does not exist. */
const realFolder = (path: string): string => (existsSync(path) ? realpathSync(path) : resolve(path))

/** This env and, when XDG_CONFIG_HOME moves the config folder, the one without it: an uninstall clears both, and an agent wired in either is one the user chose. */
export function xdgEnvs(env: InstallEnv): readonly InstallEnv[] {
  const plain = withoutXdg(env)
  return realFolder(xdgConfigDir(env)) === realFolder(xdgConfigDir(plain)) ? [env] : [env, plain]
}

type OpencodeFolderEnv = Pick<InstallEnv, 'homeDir'> & Partial<Pick<InstallEnv, 'xdgConfigHomeEnv' | 'opencodeConfigDirEnv'>>

/**
 * The folder OpenCode keeps its config and plugins in: OPENCODE_CONFIG_DIR
 * itself when set, in place of the usual one (its Global layer in
 * packages/core, OpenCode 2.x, read 2026-12-24), else `opencode` under the XDG
 * folder. A relative value would mean another folder for every place OpenCode
 * is started in, so it does not count.
 */
export function opencodeConfigDir(env: OpencodeFolderEnv): string {
  const own = env.opencodeConfigDirEnv
  return own !== undefined && own !== '' && isAbsolute(own) ? own : join(xdgConfigDir(env), 'opencode')
}

/** Like xdgEnvs for OpenCode: this env and the ones without its variables, one per folder they lead to. */
export function opencodeEnvs(env: InstallEnv): readonly InstallEnv[] {
  const byFolder = new Map<string, InstallEnv>()
  for (const each of [env, ...xdgEnvs({ ...env, opencodeConfigDirEnv: undefined })]) {
    const folder = realFolder(opencodeConfigDir(each))
    if (!byFolder.has(folder)) byFolder.set(folder, each)
  }
  return [...byFolder.values()]
}

export function installPaths(env: Pick<InstallEnv, 'homeDir' | 'dataDir' | 'projectRoot'> & Partial<Pick<InstallEnv, 'cwd' | 'codexHomeEnv' | 'xdgConfigHomeEnv' | 'opencodeConfigDirEnv'>>): InstallPaths {
  const codexHome = resolveCodexHome(env.codexHomeEnv, env.homeDir, env.cwd ?? env.homeDir)
  const codexDir = codexHome.ok ? codexHome.dir : join(env.homeDir, '.codex')
  const opencodePluginsDir = join(opencodeConfigDir(env), 'plugins')
  const launchAgentsDir = join(env.homeDir, 'Library', 'LaunchAgents')
  const logsDir = join(env.dataDir, 'logs')
  return {
    claudeDir: join(env.homeDir, '.claude'),
    claudeSettings: join(env.homeDir, '.claude', 'settings.json'),
    opencodePluginsDir,
    opencodePlugin: join(opencodePluginsDir, PLUGIN_FILE_NAME),
    legacyOpencodePlugin: join(opencodePluginsDir, LEGACY_PLUGIN_FILE_NAME),
    launchAgentsDir,
    launchAgentPlist: join(launchAgentsDir, `${LAUNCH_AGENT_LABEL}.plist`),
    legacyLaunchAgentPlist: join(launchAgentsDir, `${LEGACY_LAUNCH_AGENT_LABEL}.plist`),
    pluginEntry: join(env.projectRoot, 'src', 'plugins', 'plugins', 'opencode.ts'),
    logsDir,
    logFile: join(logsDir, 'daemon.log'),
    codexDir,
    codexHooks: join(codexDir, 'hooks.json'),
    cursorDir: join(env.homeDir, '.cursor'),
    cursorHooks: join(env.homeDir, '.cursor', 'hooks.json'),
    hostVersionsFile: join(env.dataDir, HOST_VERSIONS_FILE),
    legacyDataDir: join(env.homeDir, LEGACY_DATA_DIR_NAME),
  }
}

/** The platform this env describes; WSL counts only on Linux. */
export function platformOf(env: Pick<InstallEnv, 'platform' | 'wsl'>): PlatformInfo {
  const os = requireOs(env.platform)
  return { os, wsl: os === 'linux' && env.wsl === true, node: env.platform }
}

/** Where a line the person must act on goes: above the bar on a terminal run, else the output like any other. */
export function noticeOf(env: Pick<InstallEnv, 'out' | 'notice'>): (line: string) => void {
  return env.notice ?? env.out
}

export { errorMessage } from '../../system/errors'

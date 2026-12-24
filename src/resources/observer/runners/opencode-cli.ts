// Observer through the user's own `opencode` CLI and whatever providers they
// signed in to there. The run is `opencode run --standalone`, so it gets a
// private server rather than the user's background service (which loads their
// config and plugins, Kinfold's own plugin among them). That server sees:
//   - an empty config dir of our own, and project, Claude Code, update and
//     models-fetch loading turned off
//   - inline config defining one primary agent whose last permission rule
//     denies everything, plus policies denying tool use and MCP
// The system prompt lives in that inline config; the untrusted session text
// goes on stdin only. Every run is saved as a session in OpenCode's database,
// so cleanup deletes it by id, or by the run's unique title when no id came
// back. Plugins in OpenCode's system dir load whatever OPENCODE_CONFIG_DIR
// says, and so do those named by the config there, by macOS's managed
// preferences or by the policy in the Windows registry, so a run is refused
// (config_invalid) while there is any.
// Flags and event names were checked against opencode 2.1.4 docs and source.

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join, win32 } from 'node:path'
import { isRecord } from '../../../system/contract/event'
import { ObserverError } from '../types'
import { type CliAdapter, type CliParsed, type CliRunContext, type Semver, parseSemver } from './cli-core'
import { cliFailure } from './cli-error'
import type { SpawnFn, SpawnRequest, SpawnResult } from './claude-cli'
import { errorCode } from '../../../system/errors'
import { type OsName, currentPlatform } from '../../../system/platform/platform'
import { windowsToolPath } from '../../../system/platform/windows-tool'

export const OPENCODE_MIN_VERSION: Semver = [2, 0, 0]
export const OBSERVER_AGENT = 'kinfold-observer'

const CONFIG_DIR = 'config'
const CONFIG_DIR_MODE = 0o700
const COMMAND_TIMEOUT_MS = 30_000
const VERSION_PATTERN = /\bv?(\d+)\.(\d+)\.(\d+)/
/** OpenCode substitutes `{env:…}` and `{file:…}` anywhere in config text; spaces and case are not trusted to matter. */
const SUBSTITUTION = /\{\s*(env|file)\s*:/i
const WINDOWS_DRIVE = 'C:\\'
const SYSTEM_PLUGIN_DIRS = ['plugin', 'plugins'] as const
const SYSTEM_CONFIG_FILES = ['opencode.json', 'opencode.jsonc'] as const
const MANAGED_FILE = 'ai.opencode.managed.plist'
/** A `plugin` or `plugins` key in a property list: XML, or binary, where a string of 6 or 7 characters starts with the byte 0x56 or 0x57. */
const MANAGED_PLUGIN_KEY = /<key>\s*plugins?\s*<\/key>|Vplugin|Wplugins/
/** The registry value an organization's Windows policy keeps OpenCode's config in, as JSON (its config/managed.ts, read 2026-12-24). */
const POLICY_KEY = 'HKLM\\SOFTWARE\\Policies\\opencode'
const POLICY_VALUE = 'Config'
/** `    Config    REG_SZ    {…}`: the text may hold line breaks, so it runs to the end. */
const POLICY_OUTPUT = /^[ \t]*Config[ \t]+REG_[A-Z_]+[ \t]*([\s\S]*)/im
/** reg.exe's exit code when the key or the value is not there. */
const REG_NOT_FOUND = 1
const REG_TIMEOUT_MS = 5_000
const SYSTEM_PLUGINS_DETAIL = 'opencode has system-wide plugins, which would run inside the observer'
/** An id we pass back on argv: never empty, never flag-shaped. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

/** Types that are only model output or step markers. Every other type counts as a tool event. */
const OUTPUT_TYPES: ReadonlySet<string> = new Set(['text', 'reasoning', 'step_start', 'step_finish'])

const DENY_ALL = { action: '*', resource: '*', effect: 'deny' } as const
const POLICIES = [
  { action: 'tool.use', resource: '*', effect: 'deny' },
  { action: 'integration.use', resource: 'mcp:*', effect: 'deny' },
] as const

function configContent(system: string | null): string {
  const agent = { mode: 'primary', ...(system !== null ? { system } : {}), permissions: [DENY_ALL] }
  return JSON.stringify({
    default_agent: OBSERVER_AGENT,
    share: 'disabled',
    update: 'disable',
    snapshots: false,
    policies: POLICIES,
    agents: { [OBSERVER_AGENT]: agent },
  })
}

function envFor(runDir: string, baseEnv: Record<string, string>, system: string | null): Record<string, string> {
  return {
    ...baseEnv,
    OPENCODE_CONFIG_DIR: join(runDir, CONFIG_DIR),
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_CONFIG_CONTENT: configContent(system),
  }
}

/** Without a system prompt: for listModels, and cleanup when no invocation was built. */
function isolatedEnv(runDir: string, baseEnv: Record<string, string>): Record<string, string> {
  return envFor(runDir, baseEnv, null)
}

/** The empty config dir OPENCODE_CONFIG_DIR names. Details carry the error code only, never the path. */
function makeConfigDir(runDir: string): void {
  const dir = join(runDir, CONFIG_DIR)
  try {
    mkdirSync(dir, { recursive: true, mode: CONFIG_DIR_MODE })
    chmodSync(dir, CONFIG_DIR_MODE)
  } catch (error: unknown) {
    throw new ObserverError('internal', `opencode config folder could not be made (${errorCode(error) ?? 'mkdir failed'})`)
  }
}

/**
 * Throws config_invalid when `<systemDir>/plugin` or `<systemDir>/plugins`
 * holds anything, or cannot be read. A missing dir is fine. The detail is
 * fixed, so the path never reaches a log or the dashboard.
 */
function assertNoSystemPlugins(systemDir: string): void {
  for (const name of SYSTEM_PLUGIN_DIRS) {
    let entries: string[]
    try {
      entries = readdirSync(join(systemDir, name))
    } catch (error: unknown) {
      const code = errorCode(error) ?? 'read failed'
      if (code === 'ENOENT' || code === 'ENOTDIR') continue
      throw new ObserverError('config_invalid', `opencode system plugin folder could not be read (${code})`)
    }
    if (entries.length > 0) throw new ObserverError('config_invalid', SYSTEM_PLUGINS_DETAIL)
  }
}

/** The file's text, null when there is none; one that cannot be read refuses the run. */
function systemText(path: string, encoding: 'utf8' | 'latin1'): string | null {
  try {
    return readFileSync(path, encoding)
  } catch (error: unknown) {
    const code = errorCode(error) ?? 'read failed'
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw new ObserverError('config_invalid', `opencode system config could not be read (${code})`)
  }
}

const isEmptyList = (value: unknown): boolean =>
  value === undefined || value === null || (typeof value === 'object' && Object.keys(value).length === 0)

/** Throws config_invalid when the OpenCode config in `text` names a plugin, or is not a config this can read. */
function assertNamesNoPlugin(text: string | null): void {
  if (text === null || text.trim() === '') return
  let config: unknown
  try {
    config = Bun.JSONC.parse(text)
  } catch {
    config = null
  }
  if (!isRecord(config)) throw new ObserverError('config_invalid', 'opencode system config could not be read as JSON')
  if (!isEmptyList(config.plugin) || !isEmptyList(config.plugins)) throw new ObserverError('config_invalid', SYSTEM_PLUGINS_DETAIL)
}

type RegSpawn = (cmd: string[]) => { exitCode: number | null; stdout: string }

const spawnReg: RegSpawn = (cmd) => {
  const child = Bun.spawnSync(cmd, { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: REG_TIMEOUT_MS, windowsHide: true })
  return { exitCode: child.exitCode, stdout: child.stdout.toString() }
}

/**
 * The OpenCode config an organization's Windows policy sets, or null when there
 * is none. An answer reg.exe cannot give refuses the run, with no word of the
 * content in the detail. OpenCode reads the key as this same user, so what this
 * user may not see does not reach it either.
 */
export function readOpencodePolicy(env: Readonly<Record<string, string | undefined>>, spawn: RegSpawn = spawnReg): string | null {
  const unreadable = (why: string) => new ObserverError('config_invalid', `opencode policy in the Windows registry could not be read (${why})`)
  let answer: ReturnType<RegSpawn>
  try {
    answer = spawn([windowsToolPath(env.SystemRoot, 'System32\\reg.exe'), 'query', POLICY_KEY, '/v', POLICY_VALUE])
  } catch (error: unknown) {
    throw unreadable(errorCode(error) ?? 'spawn failed')
  }
  if (answer.exitCode === REG_NOT_FOUND) return null
  if (answer.exitCode !== 0) throw unreadable(`exit ${answer.exitCode ?? 'none'}`)
  const value = POLICY_OUTPUT.exec(answer.stdout)?.[1]
  if (value === undefined) throw unreadable('no value')
  return value
}

/** Throws config_invalid when managed preferences hold a plugin key. */
function assertNoManagedPlugins(path: string): void {
  if (MANAGED_PLUGIN_KEY.test(systemText(path, 'latin1') ?? '')) throw new ObserverError('config_invalid', SYSTEM_PLUGINS_DETAIL)
}

/** Where macOS puts the preferences an organization manages, for OpenCode: the user's, then the machine's (its config/managed.ts, read 2026-12-24). */
export function opencodeManagedFiles(os: OsName, user: string): string[] {
  return os === 'macos' ? [`/Library/Managed Preferences/${user}/${MANAGED_FILE}`, `/Library/Managed Preferences/${MANAGED_FILE}`] : []
}

/**
 * OpenCode's system-wide config dirs (its docs, "Config", and
 * core/src/config/discovery.ts). Their plugins escape the OPENCODE_CONFIG_DIR
 * redirect. On Windows 2.1 reads %ProgramData%, which the child env does not
 * carry, and falls back to C:; later versions use the drive Windows runs from.
 */
export function opencodeSystemDirs(os: OsName, env: Readonly<Record<string, string | undefined>>): string[] {
  if (os === 'macos') return ['/Library/Application Support/opencode']
  if (os === 'linux') return ['/etc/opencode']
  const drives = [WINDOWS_DRIVE, win32.parse(env.SystemRoot ?? '').root || WINDOWS_DRIVE]
  return [...new Set(drives.map((drive) => win32.join(drive, 'ProgramData', 'opencode')))]
}

type InvocationInput = { binaryPath: string; runDir: string; model: string; system: string; title: string; env: Record<string, string> }

interface SystemSources {
  systemDirs: readonly string[]
  managedFiles: readonly string[]
  policy: () => string | null
}

function invocation(input: InvocationInput, { systemDirs, managedFiles, policy }: SystemSources) {
  // A model like `--auto` would be read as a flag. Not quoted: settings text stays out of details.
  if (input.model === '' || input.model.startsWith('-')) throw new ObserverError('config_invalid', 'opencode model must not start with -')
  // Checked on every run, right before it is built, so a plugin added later still stops it.
  for (const systemDir of systemDirs) {
    assertNoSystemPlugins(systemDir)
    for (const name of SYSTEM_CONFIG_FILES) assertNamesNoPlugin(systemText(join(systemDir, name), 'utf8'))
  }
  for (const path of managedFiles) assertNoManagedPlugins(path)
  assertNamesNoPlugin(policy())
  const env = envFor(input.runDir, input.env, input.system)
  // The system prompt is the only caller text in the config; check it raw (JSON escapes a tab
  // or newline) and the whole config text too.
  if (SUBSTITUTION.test(input.system) || SUBSTITUTION.test(env.OPENCODE_CONFIG_CONTENT!)) {
    throw new ObserverError('internal', 'observer system prompt holds an OpenCode config substitution')
  }
  makeConfigDir(input.runDir)
  return {
    cmd: [input.binaryPath, 'run', '--standalone', '--agent', OBSERVER_AGENT, '--model', input.model, '--format', 'json', '--title', input.title],
    env,
    files: [],
  }
}

interface Scan {
  text: string
  sawText: boolean
  sessionId: string | null
  toolEvents: number
  malformedLines: number
  sawError: boolean
}

function scanEvents(stdout: string): Scan {
  const scan: Scan = { text: '', sawText: false, sessionId: null, toolEvents: 0, malformedLines: 0, sawError: false }
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch {
      scan.malformedLines += 1
      continue
    }
    if (!isRecord(event)) {
      scan.malformedLines += 1
      continue
    }
    if (scan.sessionId === null && typeof event.sessionID === 'string' && SESSION_ID_PATTERN.test(event.sessionID)) scan.sessionId = event.sessionID
    const type = event.type
    if (type === 'error') {
      scan.sawError = true
    } else if (typeof type !== 'string' || !OUTPUT_TYPES.has(type)) {
      scan.toolEvents += 1
    } else if (type === 'text') {
      const part = isRecord(event.part) ? event.part : null
      if (part === null || typeof part.text !== 'string') scan.malformedLines += 1
      else {
        scan.text += part.text
        scan.sawText = true
      }
    }
  }
  return scan
}

/**
 * Tool events win over every other finding, so a failed or garbled run still
 * reports them to the core. Details are fixed strings and counts only.
 */
function parse(stdout: string): CliParsed {
  const scan = scanEvents(stdout)
  const base = { model: null, sessionId: scan.sessionId }
  if (scan.toolEvents > 0) return { ...base, text: scan.text, toolEvents: scan.toolEvents }
  if (scan.malformedLines > 0) throw new ObserverError('bad_response', `opencode output had ${scan.malformedLines} unreadable line(s)`)
  if (scan.sawError) throw new ObserverError('bad_response', 'opencode reported an error')
  if (!scan.sawText) throw new ObserverError('bad_response', 'opencode output has no text')
  return { ...base, text: scan.text, toolEvents: 0 }
}

/** Spawns one short opencode command; failures get fixed details. */
async function runCommand(spawn: SpawnFn, request: Omit<SpawnRequest, 'stdin' | 'timeoutMs'>, label: string): Promise<SpawnResult> {
  let result: SpawnResult
  try {
    result = await spawn({ ...request, stdin: '', timeoutMs: COMMAND_TIMEOUT_MS })
  } catch (error: unknown) {
    const code = errorCode(error) ?? 'spawn failed'
    throw new ObserverError(code === 'ENOENT' ? 'cli_missing' : 'internal', `${label} could not start (${code})`)
  }
  if (result.timedOut) throw new ObserverError('timeout', `${label} did not finish in ${COMMAND_TIMEOUT_MS} ms`)
  if (result.exitCode !== 0) throw cliFailure(`${label} exited ${result.exitCode}`, result.stderr ?? '')
  return result
}

/** Ids of sessions whose title is exactly `title`. Accepts a bare array or `{sessions: [...]}`. */
function sessionIdsTitled(stdout: string, title: string): string[] {
  let value: unknown
  try {
    value = JSON.parse(stdout)
  } catch {
    throw new ObserverError('bad_response', 'opencode session list output is not JSON')
  }
  const entries = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.sessions) ? value.sessions : null
  if (entries === null) throw new ObserverError('bad_response', 'opencode session list output has no session list')
  const ids: string[] = []
  for (const entry of entries) {
    if (!isRecord(entry) || entry.title !== title) continue
    if (typeof entry.id === 'string' && SESSION_ID_PATTERN.test(entry.id)) ids.push(entry.id)
  }
  return ids
}

async function deleteSession(ctx: CliRunContext, id: string): Promise<void> {
  await runCommand(ctx.spawn, { cmd: [ctx.binaryPath, 'session', 'delete', '--standalone', id], cwd: ctx.runDir, env: ctx.env }, 'opencode session delete')
}

/**
 * Deletes the run's saved session. Same env and cwd as the run, so the same
 * database and project. With no id (timeout, crash, garbled output) it deletes
 * only sessions whose title equals this run's random title. A run folder
 * without the config dir means `opencode run` was never built, so there is
 * nothing to delete.
 */
async function cleanup(ctx: CliRunContext): Promise<void> {
  if (ctx.sessionId !== null) return deleteSession(ctx, ctx.sessionId)
  if (!existsSync(join(ctx.runDir, CONFIG_DIR))) return
  const listed = await runCommand(
    ctx.spawn,
    { cmd: [ctx.binaryPath, 'session', 'list', '--standalone', '--format', 'json'], cwd: ctx.runDir, env: ctx.env },
    'opencode session list',
  )
  let firstError: unknown = null
  for (const id of sessionIdsTitled(listed.stdout, ctx.title)) {
    try {
      await deleteSession(ctx, id)
    } catch (error: unknown) {
      firstError ??= error
    }
  }
  if (firstError !== null) throw firstError
}

async function listModels(ctx: Omit<CliRunContext, 'title' | 'sessionId'>): Promise<string[]> {
  makeConfigDir(ctx.runDir)
  const result = await runCommand(ctx.spawn, { cmd: [ctx.binaryPath, 'models', '--standalone'], cwd: ctx.runDir, env: ctx.env }, 'opencode models')
  const models = result.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '')
  if (models.length === 0) throw new ObserverError('bad_response', 'opencode models output names no model')
  return models
}

export interface OpencodeAdapterOptions {
  /** OpenCode's system-wide dirs; tests point them at temp dirs. */
  systemDirs?: readonly string[]
  /** The managed preferences files; tests point them at temp files. */
  managedFiles?: readonly string[]
  /** The config in the Windows policy; by default read from the registry, on Windows only. */
  policy?: () => string | null
}

export function createOpencodeAdapter(options: OpencodeAdapterOptions = {}): CliAdapter {
  return {
    provider: 'opencode-cli',
    binary: 'opencode',
    extraEnv: ['XDG_DATA_HOME', 'OPENCODE_DB'],
    minVersion: OPENCODE_MIN_VERSION,
    parseVersion: (stdout) => parseSemver(VERSION_PATTERN, stdout),
    isolatedEnv,
    invocation: (input) => {
      const { os } = currentPlatform()
      return invocation(input, {
        systemDirs: options.systemDirs ?? opencodeSystemDirs(os, process.env),
        managedFiles: options.managedFiles ?? opencodeManagedFiles(os, os === 'macos' ? userInfo().username : ''),
        policy: options.policy ?? (() => (os === 'windows' ? readOpencodePolicy(process.env) : null)),
      })
    },
    parse,
    cleanup,
    listModels,
  }
}

export const opencodeAdapter: CliAdapter = createOpencodeAdapter()

// Plan actions for the OpenCode plugin file, the Codex and Cursor hook files
// and for the host_version record, in the same form install.ts builds for
// Claude Code: read the file
// (an unparseable one is left untouched and that host's hooks are skipped,
// with the reason), merge ours in with host-hooks.ts, back the original up
// before the first change, write it atomically. Uninstall takes only our
// entries out: the original bytes go back when nothing else changed, and a
// hooks file Kinfold made goes with them. Planning only reads;
// nothing here runs unless the host was detected or named by --hosts, so a
// machine without Codex or Cursor never has those files touched.
// Codex's MCP server goes into config.toml beside its hooks file
// (families/toml-file.ts); Cursor's is in profiles/cursor.ts.
// Codex's files sit under CODEX_HOME when that is set (codex-home.ts). An
// unusable CODEX_HOME skips Codex with the reason, since Codex would not start
// with it either; uninstall also cleans ~/.codex, where an install run without
// CODEX_HOME would have put our entries.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { isRecord } from '../../system/contract/event'
import { normalizeVersion, parseHostVersions, serializeHostVersions, statMtime, type HostVersionRecord, type HostVersionRecords } from '../adapters/host-version'
import { type EmbeddedAssets, embeddedAssets } from '../../system/runtime/embedded'
import { DATA_FILE_MODE } from '../../resources/store/data-dir'
import type { HostDetection } from './detectors'
import { type InstallEnv, codexHomeProblem, errorMessage, installPaths, noticeOf } from '../../resources/install-plan/env'
import { type Settings, isLinked, planOrSkip, plannedBackup, readJsonObject, readTextOrNull, requireWritableLink, serializeJson, uninstallText } from '../../resources/install-plan/files'
import type { WiringState } from './families/claude-hooks'
import { CODEX_HOOK_SPEC, CURSOR_HOOK_SPEC, type CommandHookHost, type CommandHookSpec, inspectHostHooks, mergeHostHooks, removeHostHooks } from './families/host-hooks'
import { hookTarget } from './families/json-hooks'
import type { Action } from '../../resources/install-plan/action'
import { type PluginFileSpec, isOwnShim, pluginFileActions, pluginFileLine, pluginFileState, pluginFileUninstallActions } from './families/plugin-file'
import { tomlMcpActions, tomlMcpState, tomlMcpUninstallActions } from './families/toml-file'
import { PLUGIN_FILE_NAME } from '../../system/names'

const DIR_MODE = 0o755
const FILE_MODE = 0o644

export const HOST_HOOK_SPECS: Readonly<Record<CommandHookHost, CommandHookSpec>> = { codex: CODEX_HOOK_SPEC, cursor: CURSOR_HOOK_SPEC }

/** Codex runs a non-managed hook only after the user reviews it in /hooks; the hash changes when we rewrite it. */
export const CODEX_TRUST_NOTE = 'codex: open Codex and run /hooks to review and trust the Kinfold hooks; Codex skips untrusted hooks'

function hostFiles(env: InstallEnv, host: CommandHookHost): { dir: string; file: string } {
  const paths = installPaths(env)
  return host === 'codex' ? { dir: paths.codexDir, file: paths.codexHooks } : { dir: paths.cursorDir, file: paths.cursorHooks }
}

/** OpenCode's plugin file: the generic plugin-file writer with OpenCode's folder. */
export const OPENCODE_PLUGIN_SPEC: PluginFileSpec = { dir: (env) => installPaths(env).opencodePluginsDir, fileName: PLUGIN_FILE_NAME, host: 'opencode', label: 'OpenCode' }

export const opencodeInstallActions = (env: InstallEnv, assets: EmbeddedAssets | null = embeddedAssets()): Promise<Action[]> => pluginFileActions(env, OPENCODE_PLUGIN_SPEC, assets)

export const opencodeUninstallActions = (env: InstallEnv): Action[] => pluginFileUninstallActions(env, OPENCODE_PLUGIN_SPEC)

/** The plugin file's state, read-only; a file that is not ours reads as 'foreign'. */
export const opencodeWiringState = (env: InstallEnv): WiringState | 'foreign' => pluginFileState(env, OPENCODE_PLUGIN_SPEC)

/** For status: the plugin file's state with its path. */
export const opencodeWiringLine = (env: InstallEnv): string => pluginFileLine(env, OPENCODE_PLUGIN_SPEC)

const skipLine = (host: CommandHookHost) => (reason: string): string => `${host}: hooks skipped; ${reason}`

export const hostHookInstallActions = (env: InstallEnv, host: CommandHookHost): Action[] =>
  planOrSkip(noticeOf(env), skipLine(host), () => installActions(env, host))

export const hostHookUninstallActions = (env: InstallEnv, host: CommandHookHost): Action[] =>
  planOrSkip(noticeOf(env), skipLine(host), () => uninstallActions(env, host))

function installActions(env: InstallEnv, host: CommandHookHost): Action[] {
  const problem = host === 'codex' ? codexHomeProblem(env) : null
  if (problem !== null) {
    noticeOf(env)(`codex: ${problem}; Codex will not start with it either, so its hooks and MCP server were not wired. Fix or unset CODEX_HOME and rerun`)
    return []
  }
  const { dir, file: path } = hostFiles(env, host)
  if (host === 'codex' && env.codexHomeEnv !== undefined && env.codexHomeEnv !== '') env.out(`codex: CODEX_HOME is set; using ${path}`)
  const file = readJsonObject(path)
  const merge = mergeHostHooks(HOST_HOOK_SPECS[host], file.exists ? file.value : {}, hookTarget(env, host))
  if (!merge.changed) {
    env.out(`${host}: hooks already wired in ${path}`)
    return []
  }
  requireWritableLink(path)
  const backup = plannedBackup(path, env.now())
  const parts = [
    merge.added.length > 0 ? `add Kinfold hooks for ${merge.added.join(', ')}` : '',
    merge.replaced.length > 0 ? `replace Kinfold hooks for ${merge.replaced.join(', ')}` : '',
    'every other key and hook kept',
  ].filter((part) => part !== '')
  // The person has to do this in Codex, or it skips the hooks: it must not sit behind the progress bar.
  if (host === 'codex') noticeOf(env)(CODEX_TRUST_NOTE)
  return [
    ...(existsSync(dir) ? [] : [{ kind: 'mkdir', path: dir, mode: DIR_MODE } as const]),
    ...(backup !== null ? [{ kind: 'backup', from: path, to: backup } as const] : []),
    { kind: 'write', path, content: serializeJson(merge.settings, file.exists ? file.text : null), before: file.exists ? file.text : null, mode: file.exists ? file.mode : FILE_MODE, summary: parts.join('; ') },
  ]
}

/** The settings without what our merge adds around the entries and a removal leaves: an empty hooks object and the file's version. */
function withoutFrame(spec: CommandHookSpec, settings: Settings): Settings {
  const empty = isRecord(settings.hooks) && Object.keys(settings.hooks).length === 0
  return Object.fromEntries(Object.entries(settings).filter(([key, value]) => !(key === 'hooks' && empty) && !(key === 'version' && value === spec.version)))
}

function uninstallActions(env: InstallEnv, host: CommandHookHost): Action[] {
  const { file: path } = hostFiles(env, host)
  const file = readJsonObject(path)
  if (!file.exists) return []
  const spec = HOST_HOOK_SPECS[host]
  const result = removeHostHooks(spec, file.value)
  if (result.removed === 0) return []
  requireWritableLink(path)
  const backup = plannedBackup(path, env.now())
  // No backup beside it means there was no file before ours. A link is the user's own either way, and only its file is emptied.
  if (backup !== null && !isLinked(path) && Object.keys(withoutFrame(spec, result.settings)).length === 0) {
    return [{ kind: 'remove', path, summary: 'the hooks file Kinfold made, which holds nothing else' }]
  }
  return [
    ...(backup !== null ? [{ kind: 'backup', from: path, to: backup } as const] : []),
    { kind: 'write', path, content: uninstallText(path, result.settings, file.text, (settings) => withoutFrame(spec, settings)), before: file.text, mode: file.mode, summary: `remove ${result.removed} Kinfold hook entries; every other key and hook kept` },
  ]
}

/** The state of a host's hooks against what an install would write on this env, the Windows form included. */
function inspectHooks(env: InstallEnv, host: CommandHookHost, settings: Readonly<Record<string, unknown>>): WiringState {
  const target = hookTarget(env, host)
  return inspectHostHooks(HOST_HOOK_SPECS[host], settings, target.entry, target.windows)
}

const codexConfigPath = (env: InstallEnv): string => join(installPaths(env).codexDir, 'config.toml')

/** Codex's hooks and its MCP server, two files under one home; an unusable CODEX_HOME gets neither. */
export function codexInstallActions(env: InstallEnv): Action[] {
  const hooks = hostHookInstallActions(env, 'codex')
  return codexHomeProblem(env) === null ? [...hooks, ...tomlMcpActions(env, codexConfigPath(env), 'codex')] : hooks
}

/** Codex's entries under CODEX_HOME and, when that is elsewhere, under ~/.codex too. */
export function codexUninstallActions(env: InstallEnv): Action[] {
  const fallback = { ...env, codexHomeEnv: undefined }
  const homes = installPaths(fallback).codexDir === installPaths(env).codexDir ? [env] : [env, fallback]
  return homes.flatMap((home) => [...hostHookUninstallActions(home, 'codex'), ...tomlMcpUninstallActions(home, codexConfigPath(home), 'codex')])
}

/** For status: the hooks, then the server search runs on. */
export function codexWiringLine(env: InstallEnv): string {
  const hooks = hostWiringLine(env, 'codex')
  return codexHomeProblem(env) === null ? `${hooks}; MCP ${tomlMcpState(env, codexConfigPath(env), 'codex')} in ${codexConfigPath(env)}` : hooks
}

/** The wiring state alone, read-only; 'unknown' when the file cannot be read or CODEX_HOME is unusable. */
export function hostWiringState(env: InstallEnv, host: CommandHookHost): WiringState | 'unknown' {
  if (host === 'codex' && codexHomeProblem(env) !== null) return 'unknown'
  try {
    const file = readJsonObject(hostFiles(env, host).file)
    return file.exists ? inspectHooks(env, host, file.value) : 'no'
  } catch {
    return 'unknown'
  }
}

/** For status: yes/no/stale/partial with the file, read-only. */
export function hostWiringLine(env: InstallEnv, host: CommandHookHost): string {
  const { file: path } = hostFiles(env, host)
  const problem = host === 'codex' ? codexHomeProblem(env) : null
  if (problem !== null) return `unknown (${problem}) in ${path}`
  try {
    const file = readJsonObject(path)
    return `${file.exists ? inspectHooks(env, host, file.value) : 'no (no hooks.json)'} in ${path}`
  } catch (error: unknown) {
    return `unknown (${errorMessage(error)}) in ${path}`
  }
}

function recordFor(detection: HostDetection, now: number): HostVersionRecord | null {
  if (!detection.selected || detection.version === null) return null
  const version = normalizeVersion(detection.version) ?? detection.version
  const stampPath = detection.stampPath ?? null
  const mtimeMs = stampPath === null ? null : statMtime(stampPath)
  return { version, recordedAt: now, binary: stampPath !== null && mtimeMs !== null ? { path: stampPath, mtimeMs } : null }
}

const sameRecord = (a: HostVersionRecord | undefined, b: HostVersionRecord): boolean =>
  a !== undefined && a.version === b.version && JSON.stringify(a.binary) === JSON.stringify(b.binary)

function currentRecords(path: string): HostVersionRecords {
  const text = readTextOrNull(path)
  if (text === null) return {}
  try {
    return parseHostVersions(JSON.parse(text))
  } catch {
    return {}
  }
}

/**
 * One write of <dataDir>/host-versions.json when a selected host's version or
 * binary stamp changed. Hosts not detected this run keep their old entry, and
 * recordedAt alone never causes a write, so a re-run is a no-op.
 */
export function hostVersionActions(env: InstallEnv, detections: readonly HostDetection[]): Action[] {
  const path = installPaths(env).hostVersionsFile
  const current = currentRecords(path)
  const now = env.now()
  const fresh = detections.flatMap((detection) => {
    const record = recordFor(detection, now)
    return record === null || sameRecord(current[detection.host], record) ? [] : [[detection.host, record] as const]
  })
  if (fresh.length === 0) return []
  const next: HostVersionRecords = { ...current, ...Object.fromEntries(fresh) }
  const summary = `record host_version for ${fresh.map(([host, record]) => `${host} ${record.version}`).join(', ')}`
  return [{ kind: 'write', path, content: serializeHostVersions(next), mode: DATA_FILE_MODE, summary }]
}

/** The plugin shim under its old name, when we wrote it; the install plan puts this after kinfold.js is written. */
export function legacyShimRemoval(env: InstallEnv): Action[] {
  const path = installPaths(env).legacyOpencodePlugin
  const text = readTextOrNull(path)
  if (text === null) return []
  if (!isOwnShim(text)) {
    env.out(`opencode: ${path} is not a plugin shim we wrote; left alone`)
    return []
  }
  return [{ kind: 'remove', path, summary: 'the plugin shim under its old name, now that kinfold.js is in place' }]
}

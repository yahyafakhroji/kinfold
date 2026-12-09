// The one-time move of a Shared Agent Memory install to the Kinfold names, run
// by `kinfold install` before anything else is planned:
//   1. stop dev.shared-agent-memory.daemon, and refuse while any daemon still
//      answers /health (it would keep writing to the store being moved);
//   2. copy each Keychain entry from service shared-agent-memory to kinfold,
//      never replacing an entry, and read the copy back; a kinfold entry that
//      already holds a different value stops the migration;
//   3. rename ~/.shared-agent-memory to ~/.kinfold (one rename, same volume)
//      and leave a symlink at the old path for processes still on old code;
//   4. remove the old plist, then each old Keychain entry, each only after its
//      kinfold copy reads back equal again;
//   5. the install plan that follows writes the kinfold MCP entries and
//      plugin shim, removes each old one only after its kinfold one is
//      written, and starts dev.kinfold.daemon.
// Nothing is deleted before the rename, so a failed step up to there leaves the
// old install whole (its plist starts it again at login), and a failed install
// step never leaves an agent without a memory entry. Every step checks
// the state it finds, so a rerun after a partial migration finishes the rest
// and a run after a full one plans nothing. Values travel only through
// `security -i` stdin and are compared in memory; descriptions say <hidden>.

import { existsSync, lstatSync, renameSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DAEMON_INFO_FILE } from '../../resources/store/data-dir'
import { envName } from '../../system/env-names'
import { DATA_DIR_NAME, LEGACY_KEYCHAIN_SERVICE, LEGACY_LAUNCH_AGENT_LABEL } from '../../system/names'
import { DB_KEY_NEXT_REF, DB_KEY_REF, KEYCHAIN_SERVICE } from '../../resources/secrets/credentials'
import { HMAC_LEGACY_REF, HMAC_MASTER_REF } from '../../resources/secrets/hmac-keys'
import type { KeyStore } from '../../resources/secrets/key-store'
import { type LegacyKeychain, describeLegacyDelete, legacyKeychainOf, readKeychainValue } from '../../resources/secrets/stores/keychain'
import { checkHealth, readDaemonInfo } from './daemon-client'
import { type InstallEnv, errorMessage, installPaths, platformOf } from '../../resources/install-plan/env'
import { keyStoreOf } from './key-store-choice'
import { isAgentLoaded, legacyBootoutArgv, legacyPrintArgv } from './launch-agent'
import { TAKEOVER_WAIT_MS } from './plan'
import type { Action } from '../../resources/install-plan/action'

/** Every entry a pre-rename install could hold; the migration copies the ones it finds. */
export const LEGACY_KEYCHAIN_REFS: readonly string[] = ['openrouter', HMAC_MASTER_REF, HMAC_LEGACY_REF, DB_KEY_REF, DB_KEY_NEXT_REF]

export const MIGRATION_HEALTH_WAIT_MS = 15_000
const HEALTH_POLL_MS = 250

type PathKind = 'missing' | 'dir' | 'symlink' | 'other'

function pathKind(path: string): PathKind {
  try {
    const stat = lstatSync(path)
    return stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'dir' : 'other'
  } catch {
    return 'missing'
  }
}

/** The pre-rename Keychain entries live under the old service of the Keychain store only. */
function legacyOf(store: KeyStore | null): LegacyKeychain | null {
  return store === null ? null : legacyKeychainOf(store)
}

function legacyRefs(legacy: LegacyKeychain | null): string[] {
  return legacy === null ? [] : LEGACY_KEYCHAIN_REFS.filter((ref) => legacy.exists(ref))
}

/** The old data dir move: none, a rename then a link, or only the link (a run stopped between the two). */
function dataDirMove(env: InstallEnv, otherWorkPending: boolean): Action[] {
  const from = installPaths(env).legacyDataDir
  if (from === env.dataDir) return []
  const legacy = pathKind(from)
  const current = pathKind(env.dataDir)
  if (legacy === 'dir' && current !== 'missing') {
    throw new Error(`both ${from} and ${env.dataDir} exist; kinfold will not merge them. Move one of them away and rerun; nothing was changed`)
  }
  if (legacy === 'dir') return [{ kind: 'move-data-dir', from, to: env.dataDir }]
  if (legacy === 'missing' && current === 'dir' && otherWorkPending) return [{ kind: 'move-data-dir', from, to: env.dataDir, linkOnly: true }]
  return []
}

/** The port a still-running daemon would answer on: daemon.json in the old dir, else the new one, else the default. */
function daemonPort(env: InstallEnv): number {
  const legacyDir = installPaths(env).legacyDataDir
  return readDaemonInfo(existsSync(join(legacyDir, DAEMON_INFO_FILE)) ? legacyDir : env.dataDir).port
}

export interface MigrationOptions {
  /** --takeover: wait as long as the install's takeover wait for a running daemon to stop. */
  takeover?: boolean
}

/**
 * The store and key steps, in order, or none when neither the old data dir,
 * the old LaunchAgent nor an old Keychain entry remains. The old MCP entries
 * and plugin shim are not here: the install plan removes each one after it
 * has written the kinfold one (legacyClaudeMcpRemoval, legacyShimRemoval,
 * and the opencode.json write in mcp-wiring.ts).
 * Throws, before anything changes, when both data dirs exist.
 */
export function renameMigrationActions(env: InstallEnv, options: MigrationOptions = {}): Action[] {
  const paths = installPaths(env)
  const refs = legacyRefs(legacyOf(keyStoreOf(env)))
  const plist = platformOf(env).os === 'macos' && existsSync(paths.legacyLaunchAgentPlist)
  const move = dataDirMove(env, refs.length > 0 || plist)
  if (!plist && refs.length === 0 && move.length === 0) return []
  const waitMs = options.takeover === true ? TAKEOVER_WAIT_MS : MIGRATION_HEALTH_WAIT_MS
  return [
    ...(plist ? [{ kind: 'stop-legacy-agent', uid: env.uid } as const] : []),
    { kind: 'migration-daemon-down', port: daemonPort(env), waitMs },
    ...refs.map((ref): Action => ({ kind: 'copy-keychain-entry', ref })),
    ...move,
    ...(plist ? [{ kind: 'remove', path: paths.legacyLaunchAgentPlist, summary: 'the LaunchAgent under its old name, stopped above' } as const] : []),
    ...refs.map((ref): Action => ({ kind: 'remove-legacy-keychain-entry', ref })),
  ]
}

/**
 * What a failed migration step leaves running, for its error: before the old
 * plist is removed, launchd starts the old daemon again at login; after, only
 * finishing the migration brings a daemon back.
 */
export function migrationFailureNote(actions: readonly Action[], failedIndex: number): string | null {
  const stopAt = actions.findIndex((action) => action.kind === 'stop-legacy-agent')
  if (stopAt === -1 || failedIndex <= stopAt) return 'rerun kinfold install to finish the migration'
  const plistAt = actions.findIndex((action) => action.kind === 'remove' && action.path.endsWith(`${LEGACY_LAUNCH_AGENT_LABEL}.plist`))
  return failedIndex <= plistAt
    ? 'the old daemon stays stopped until you next log in (its LaunchAgent is still there); rerun kinfold install to finish the migration'
    : 'no daemon runs until the migration finishes; rerun kinfold install to finish it'
}

export function describeMoveDataDir(from: string, to: string, linkOnly: boolean): string {
  return linkOnly
    ? `link ${from} -> ${to}: the data dir was moved already, the link at the old path was not made`
    : `move ${from} -> ${to} (one rename, same volume), then link ${from} -> ${to} so processes on the old code still find the store`
}

export function describeCopyKeychainEntry(ref: string): string {
  return `keychain: copy ${ref} from service ${LEGACY_KEYCHAIN_SERVICE} to ${KEYCHAIN_SERVICE} (value <hidden>), never replacing an entry, then read it back and compare`
}

export function describeRemoveLegacyEntry(ref: string): string {
  return describeLegacyDelete(ref)
}

interface MigrationKeychain {
  store: KeyStore
  legacy: LegacyKeychain
}

function keychainOf(env: InstallEnv): MigrationKeychain {
  const store = keyStoreOf(env)
  const legacy = legacyOf(store)
  if (store === null || legacy === null) throw new Error(`no keychain on ${env.platform}`)
  return { store, legacy }
}

/** The value under kinfold only, with no fallback to the old service. */
function currentValue(env: InstallEnv, ref: string): string | null {
  return readKeychainValue((args) => env.security({ args }), ref, KEYCHAIN_SERVICE)
}

export async function stopLegacyAgent(env: InstallEnv): Promise<void> {
  if (!(await isAgentLoaded(env, legacyPrintArgv(env.uid)))) return
  const { exitCode } = await env.run({ argv: legacyBootoutArgv(env.uid), timeoutMs: 15_000 })
  if (exitCode !== 0) throw new Error(`launchctl bootout of the old LaunchAgent failed (exit ${exitCode}); nothing was moved`)
}

export async function checkDaemonDown(env: InstallEnv, port: number, waitMs: number = MIGRATION_HEALTH_WAIT_MS): Promise<void> {
  const deadline = env.now() + waitMs
  for (;;) {
    if (!(await checkHealth(env, port)).up) return
    if (env.now() >= deadline) {
      throw new Error(`a daemon still answers /health on port ${port} and would keep writing to the store; stop it (lsof -nP -iTCP:${port} -sTCP:LISTEN, then kill the pid) and rerun; nothing was moved`)
    }
    await env.sleep(HEALTH_POLL_MS)
  }
}

/** Copies one entry to kinfold; an equal copy already there is fine, a different one stops everything. */
export function copyKeychainEntry(env: InstallEnv, ref: string): void {
  const { store, legacy } = keychainOf(env)
  const value = legacy.read(ref)
  if (value === null) throw new Error(`keychain entry ${ref} under ${LEGACY_KEYCHAIN_SERVICE} is gone or empty; nothing was deleted`)
  const existing = currentValue(env, ref)
  if (existing !== null && existing !== value) {
    throw new Error(`keychain entry ${ref} under ${KEYCHAIN_SERVICE} holds a different value than under ${LEGACY_KEYCHAIN_SERVICE}; kinfold keeps both and deletes nothing. Decide which one is right and remove the other by hand, then rerun`)
  }
  if (existing === null) store.create(ref, value)
  if (currentValue(env, ref) !== value) throw new Error(`keychain entry ${ref} under ${KEYCHAIN_SERVICE} did not read back equal after the copy; nothing was deleted`)
}

/** Deletes the old entry only while the kinfold copy reads back equal; an old entry already gone is fine. */
export function removeLegacyEntry(env: InstallEnv, ref: string): void {
  const { legacy } = keychainOf(env)
  const value = legacy.read(ref)
  if (value === null) return
  if (currentValue(env, ref) !== value) throw new Error(`keychain entry ${ref} under ${KEYCHAIN_SERVICE} does not match the old one; the old entry was kept`)
  legacy.remove(ref)
}

export function moveDataDir(env: InstallEnv, from: string, to: string): void {
  const legacy = pathKind(from)
  const current = pathKind(to)
  if (legacy === 'missing' && current === 'dir') return symlinkSync(to, from)
  if (legacy !== 'dir') throw new Error(`${from} is no longer a directory; nothing was moved`)
  if (current !== 'missing') throw new Error(`${to} appeared while install ran; nothing was moved`)
  const rename = env.renameDir ?? renameSync
  try {
    rename(from, to)
  } catch (error: unknown) {
    const crossVolume = (error as { code?: unknown } | null)?.code === 'EXDEV'
      ? `; the two paths are on different volumes: move ${from} onto the volume of ${to} yourself, or unset ${envName('DATA_DIR')} so the data dir is ${join(dirname(from), DATA_DIR_NAME)}`
      : ''
    throw new Error(`could not rename ${from} to ${to} (${errorMessage(error)}); nothing was moved or deleted${crossVolume}`)
  }
  try {
    symlinkSync(to, from)
  } catch (error: unknown) {
    throw new Error(`moved ${from} to ${to}, but the link at the old path could not be made (${errorMessage(error)}); rerun install to make it`)
  }
}

// The macOS Keychain as a KeyStore. A compiled Kinfold program reads and
// writes its items through Security.framework (security-framework.ts), so each
// item it writes trusts only that program and any other reader, `security`
// included, gets the macOS password dialog. A checkout run is `bun src/...`,
// where the trusted program would be bun itself, so it keeps the old way: the
// `security` tool, through securityCliApi below.
//
// The `security` tool also serves the pre-rename service shared-agent-memory
// and the move of items written the old way. Its writes go to `security -i` on
// stdin, never argv, which `ps` shows to every user. No value reaches argv, an
// env var, a file, a log line or an error message: errors carry codes only.

import { LEGACY_KEYCHAIN_SERVICE } from '../../../system/names'
import { type PlatformInfo, currentPlatform } from '../../../system/platform/platform'
import { isCompiledProgram } from '../../../system/runtime/program'
import { KEYCHAIN_SERVICE, assertCredentialRef, assertStorableValue } from '../credentials'
import type { KeyStore, KeyStoreModule } from '../key-store'
import { type KeychainApi, securityFrameworkApi } from './security-framework'

export interface SecurityResult {
  exitCode: number
  stdout: string
}

export type SecurityCommand = (args: readonly string[]) => SecurityResult

export interface SecurityInvocation {
  args: readonly string[]
  /** Sent to the child's stdin; the only place a secret may travel. */
  stdin?: string
}

export type SecurityRunner = (invocation: SecurityInvocation) => SecurityResult

/** `security` exits 44 when the item does not exist. */
export const ITEM_NOT_FOUND_EXIT = 44
export const SECURITY_BINARY = '/usr/bin/security'
/** Reads: hooks share a 10 s host budget, so a lookup stuck on a Keychain prompt must give up well inside it. */
export const LOOKUP_TIMEOUT_MS = 5_000
/** Installer writes, which run from a terminal and may wait on an unlock prompt. */
export const SECURITY_TIMEOUT_MS = 10_000

export interface SecuritySpawnOptions {
  stdin: Buffer | 'ignore'
  stdout: 'pipe'
  stderr: 'ignore'
  env: Record<string, string>
  timeout: number
}

/** Test seam for the `security` child; default Bun.spawnSync. */
export type SecuritySpawn = (cmd: string[], options: SecuritySpawnOptions) => { exitCode: number | null; stdout: Buffer }

const spawnSecurity: SecuritySpawn = (cmd, options) => Bun.spawnSync(cmd, options)

export const runSecurity: SecurityCommand = (args) => {
  const child = Bun.spawnSync([SECURITY_BINARY, ...args], {
    stdout: 'pipe',
    stderr: 'ignore',
    env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '' },
    timeout: LOOKUP_TIMEOUT_MS,
  })
  return { exitCode: child.exitCode ?? -1, stdout: child.stdout.toString() }
}

/** The real `security` child: a fixed PATH and the given HOME, stderr ignored. Pass LOOKUP_TIMEOUT_MS for a runner that serves reads. */
export function createSecurityRunner(homeDir: string, timeoutMs: number = SECURITY_TIMEOUT_MS, spawn: SecuritySpawn = spawnSecurity): SecurityRunner {
  return ({ args, stdin }) => {
    const child = spawn([SECURITY_BINARY, ...args], {
      stdin: stdin !== undefined ? Buffer.from(stdin) : 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      env: { PATH: '/usr/bin:/bin', HOME: homeDir },
      timeout: timeoutMs,
    })
    return { exitCode: child.exitCode ?? -1, stdout: child.stdout.toString() }
  }
}

export function keychainArgs(ref: string, service: string = KEYCHAIN_SERVICE): string[] {
  return ['find-generic-password', '-s', service, '-a', ref, '-w']
}

/** The value under one service, null when missing or empty. Throws with the exit code only. */
export function readKeychainValue(run: SecurityCommand, ref: string, service: string): string | null {
  const result = run(keychainArgs(ref, service))
  if (result.exitCode === ITEM_NOT_FOUND_EXIT) return null
  if (result.exitCode !== 0) throw new Error(`keychain lookup failed (exit ${result.exitCode})`)
  const value = result.stdout.replace(/\r?\n$/, '')
  return value === '' ? null : value
}

/** The one line `security -i` reads from stdin. `update` false never replaces an existing entry (the add fails instead). */
export function addCommandLine(ref: string, value: string, update = true, service: string = KEYCHAIN_SERVICE): string {
  assertCredentialRef(ref)
  assertStorableValue(value)
  return `add-generic-password${update ? ' -U' : ''} -s ${service} -a ${ref} -w ${value}\n`
}

export function existsArgs(ref: string, service: string = KEYCHAIN_SERVICE): string[] {
  return ['find-generic-password', '-s', service, '-a', ref]
}

export function deleteArgs(ref: string, service: string = KEYCHAIN_SERVICE): string[] {
  return ['delete-generic-password', '-s', service, '-a', ref]
}

function presence(result: SecurityResult, action: string): boolean {
  if (result.exitCode === 0) return true
  if (result.exitCode === ITEM_NOT_FOUND_EXIT) return false
  throw new Error(`keychain ${action} failed (exit ${result.exitCode})`)
}

/** Dry-run text for the rename migration's delete of an entry under the pre-rename service. */
export function describeLegacyDelete(ref: string): string {
  return `keychain: ${SECURITY_BINARY} delete-generic-password -s ${LEGACY_KEYCHAIN_SERVICE} -a ${ref}, only once the ${KEYCHAIN_SERVICE} copy reads back equal`
}

/** The pre-rename service (shared-agent-memory), for the migration that copies entries to kinfold and deletes these. */
export interface LegacyKeychain {
  exists(account: string): boolean
  /** The value, or null when there is none. Throws with an exit code only. */
  read(account: string): string | null
  /** True when an entry was deleted, false when there was none. */
  remove(account: string): boolean
}

/** A read macOS will allow only after the user approves this program in a dialog, which this process may not show. */
export class KeychainApprovalError extends Error {
  constructor(readonly account: string) {
    super(`keychain: macOS needs your approval before Kinfold can read ${account}; run kinfold update or kinfold install in a terminal`)
    this.name = 'KeychainApprovalError'
  }
}

/**
 * The old way, through the `security` tool, as a KeychainApi: for a checkout
 * run and for tests. Its items trust `security`, so `locks` is false and
 * trustsOnlySelf never answers.
 */
export function securityCliApi(run: SecurityRunner): KeychainApi {
  const exists = (service: string, account: string): boolean | { code: number } => {
    const result = run({ args: existsArgs(account, service) })
    if (result.exitCode === 0) return true
    if (result.exitCode === ITEM_NOT_FOUND_EXIT) return false
    return { code: result.exitCode }
  }
  return {
    locks: false,
    find: (service, account) => {
      const result = run({ args: keychainArgs(account, service) })
      if (result.exitCode === 0) return { status: 'ok', value: result.stdout.replace(/\r?\n$/, '') }
      return { status: result.exitCode === ITEM_NOT_FOUND_EXIT ? 'missing' : 'error', code: result.exitCode }
    },
    exists,
    createLocked: (service, account, value) => {
      const result = run({ args: ['-i'], stdin: addCommandLine(account, value, false, service) })
      if (result.exitCode !== 0) return { ok: false, code: result.exitCode }
      // `security -i` can exit 0 after a failed command, so the entry itself is the proof.
      const made = exists(service, account)
      return made === true ? { ok: true } : { ok: false, code: made === false ? ITEM_NOT_FOUND_EXIT : made.code }
    },
    remove: (service, account) => {
      const result = run({ args: deleteArgs(account, service) })
      if (result.exitCode === 0) return 'removed'
      if (result.exitCode === ITEM_NOT_FOUND_EXIT) return 'missing'
      return { code: result.exitCode }
    },
    trustsOnlySelf: () => null,
    trustsSecurityTool: () => null,
    setInteraction: () => {},
  }
}

/** Security.framework in a compiled program on macOS; the `security` tool anywhere else (a checkout run, tests). */
export function defaultKeychainApi(run: SecurityRunner, compiled: boolean = isCompiledProgram(), os: PlatformInfo['os'] = currentPlatform().os): KeychainApi {
  return compiled && os === 'macos' ? securityFrameworkApi() : securityCliApi(run)
}

/** The temporary account an item is written under while install locks it (keychain-migrate.ts). */
export const LOCKING_SUFFIX = '.locking'

/**
 * The value under kinfold only, null when missing or empty; no fallback to the
 * old service. While a move to the locked form is cut short, the locked
 * temporary copy is read when the original is gone or needs approval. Throws
 * with a code only.
 */
export function readKeychainItem(api: KeychainApi, ref: string): string | null {
  assertCredentialRef(ref)
  const found = api.find(KEYCHAIN_SERVICE, ref)
  if (found.status === 'ok') return found.value === '' ? null : found.value
  if (api.locks && (found.status === 'missing' || found.status === 'needs-approval')) {
    const copy = api.find(KEYCHAIN_SERVICE, `${ref}${LOCKING_SUFFIX}`)
    if (copy.status === 'ok' && copy.value !== '') return copy.value
  }
  if (found.status === 'missing') return null
  if (found.status === 'needs-approval') throw new KeychainApprovalError(ref)
  throw new Error(`keychain lookup failed (code ${found.code})`)
}

export function createKeychainStore(api: KeychainApi, run: SecurityRunner): KeyStore & { legacy: LegacyKeychain } {
  const command: SecurityCommand = (args) => run({ args })
  const present = (account: string): boolean => {
    const found = api.exists(KEYCHAIN_SERVICE, account)
    if (typeof found === 'boolean') return found
    throw new Error(`keychain lookup failed (code ${found.code})`)
  }
  // A move to the locked form cut short may have left the value only in the temporary copy.
  const exists = (ref: string): boolean => {
    assertCredentialRef(ref)
    return present(ref) || (api.locks && present(`${ref}${LOCKING_SUFFIX}`))
  }
  const remove = (ref: string): boolean => {
    assertCredentialRef(ref)
    const removed = api.remove(KEYCHAIN_SERVICE, ref)
    if (removed === 'removed') return true
    if (removed === 'missing') return false
    throw new Error(`keychain delete failed (code ${removed.code})`)
  }
  // A copy left by a move cut short would outlive this write or delete and be read, or restored by install, in its place.
  const dropCopy = (ref: string): boolean => {
    if (!api.locks) return false
    const removed = api.remove(KEYCHAIN_SERVICE, `${ref}${LOCKING_SUFFIX}`)
    if (removed === 'removed') return true
    if (removed === 'missing') return false
    throw new Error(`keychain delete failed (code ${removed.code})`)
  }
  const write = (ref: string, value: string): void => {
    assertCredentialRef(ref)
    assertStorableValue(value)
    const made = api.createLocked(KEYCHAIN_SERVICE, ref, value)
    if (!made.ok) throw new Error(`keychain write failed (code ${made.code})`)
  }
  const legacy: LegacyKeychain = {
    exists: (ref) => {
      assertCredentialRef(ref)
      return presence(run({ args: existsArgs(ref, LEGACY_KEYCHAIN_SERVICE) }), 'lookup')
    },
    read: (ref) => {
      assertCredentialRef(ref)
      return readKeychainValue(command, ref, LEGACY_KEYCHAIN_SERVICE)
    },
    remove: (ref) => {
      assertCredentialRef(ref)
      return presence(run({ args: deleteArgs(ref, LEGACY_KEYCHAIN_SERVICE) }), 'delete')
    },
  }
  return {
    kind: 'keychain',
    label: 'keychain',
    place: 'the Keychain',
    notes: [],
    legacy,
    exists,
    get: (ref) => {
      assertCredentialRef(ref)
      // An item install has not moved yet trusts `security`, which reads it with no dialog; this program would need a yes.
      if (api.locks && api.trustsSecurityTool(KEYCHAIN_SERVICE, ref) === true) return readKeychainValue(command, ref, KEYCHAIN_SERVICE)
      return readKeychainItem(api, ref) ?? readKeychainValue(command, ref, LEGACY_KEYCHAIN_SERVICE)
    },
    // Replacing in place would keep the old item's access list, so the item is made again.
    set: (ref, value) => {
      assertCredentialRef(ref)
      assertStorableValue(value)
      remove(ref)
      write(ref, value)
      dropCopy(ref)
    },
    create: (ref, value) => {
      if (exists(ref)) return false
      write(ref, value)
      return true
    },
    delete: (ref) => {
      const removed = remove(ref)
      return dropCopy(ref) || removed
    },
    describeSet: (ref) => api.locks
      ? `keychain: replace the item with service ${KEYCHAIN_SERVICE} and account ${ref} by one only this Kinfold program can read (value <hidden>)`
      : `keychain: ${SECURITY_BINARY} delete-generic-password -s ${KEYCHAIN_SERVICE} -a ${ref}, then ${SECURITY_BINARY} -i <<< "add-generic-password -s ${KEYCHAIN_SERVICE} -a ${ref} -w <hidden>"`,
    describeDelete: (ref) => `keychain: ${SECURITY_BINARY} delete-generic-password -s ${KEYCHAIN_SERVICE} -a ${ref}`,
    describeEntry: (ref) => `the Keychain item with service ${KEYCHAIN_SERVICE} and account ${ref}`,
  }
}

export const keychainModule: KeyStoreModule = {
  kind: 'keychain',
  label: 'keychain',
  // Never runs `security`: a locked login keychain is still the store, and a
  // probe that said otherwise would leave a new memory.db in plaintext.
  probe: () => ({ usable: true }),
  open: (deps) => createKeychainStore(deps.keychain, deps.security),
}

/** The old-service view behind a Keychain store; null for every other kind. */
export function legacyKeychainOf(store: KeyStore): LegacyKeychain | null {
  if (store.kind !== 'keychain' || !('legacy' in store)) return null
  return (store as KeyStore & { legacy: LegacyKeychain }).legacy
}

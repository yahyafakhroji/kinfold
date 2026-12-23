// Moves a Keychain item to the locked form: one only the running Kinfold
// program reads without a dialog. Run by `kinfold install` (and so `kinfold
// update`). Every step keeps the value readable somewhere:
//   1. read the value (an item written the old way through `security`, which
//      it trusts, so no dialog);
//   2. write it locked under the temporary account <account>.locking;
//   3. read that back and compare;
//   4. replace the original with a locked item (delete, create, read back);
//   5. delete the temporary one.
// A run cut short anywhere leaves either the original or the temporary item
// holding the value, and the next run finishes from there. Until then the
// keychain store reads the temporary item when the original is gone or needs
// approval, and its writes and deletes remove the temporary item, so a key
// written since always wins. No value reaches a result, a log line or an error.

import { CLAUDE_TOKEN_REF, DEFAULT_CREDENTIAL_REFS, OPENAI_COMPATIBLE_CREDENTIAL_REF } from '../../observer/settings'
import { SYSTEM_CREDENTIAL_REFS } from '../credentials'
import { LOCKING_SUFFIX, type SecurityRunner, readKeychainValue } from './keychain'
import type { KeychainApi } from './security-framework'

export type MigrateResult = 'moved' | 'already-locked' | 'absent' | { failed: string }

function lockingAccount(account: string): string {
  return `${account}${LOCKING_SUFFIX}`
}

class Stop extends Error {}

function fail(reason: string): never {
  throw new Stop(reason)
}

function present(api: KeychainApi, service: string, account: string): boolean {
  const found = api.exists(service, account)
  if (typeof found === 'boolean') return found
  return fail(`could not look up ${account} (code ${found.code})`)
}

function readLocked(api: KeychainApi, service: string, account: string): string {
  const found = api.find(service, account)
  if (found.status === 'ok') return found.value
  if (found.status === 'needs-approval') return fail(`macOS did not allow Kinfold to read ${account} (code ${found.code})`)
  return fail(`could not read ${account} (code ${found.code})`)
}

function create(api: KeychainApi, service: string, account: string, value: string): void {
  const made = api.createLocked(service, account, value)
  if (!made.ok) fail(`could not write ${account} (code ${made.code})`)
}

function remove(api: KeychainApi, service: string, account: string): void {
  const removed = api.remove(service, account)
  if (typeof removed === 'object') fail(`could not delete ${account} (code ${removed.code})`)
}

/** The original's value: through `security` for an item written the old way (it trusts `security`), else through the API. */
function readOriginal(api: KeychainApi, legacy: SecurityRunner, service: string, account: string): string {
  if (api.trustsSecurityTool(service, account) === true) {
    let value: string | null
    try {
      value = readKeychainValue((args) => legacy({ args }), account, service)
    } catch (error: unknown) {
      return fail(error instanceof Error ? error.message : 'keychain lookup failed')
    }
    return value ?? fail(`${account} is empty`)
  }
  return readLocked(api, service, account)
}

/** Steps 4 and 5: the original made again, locked, from a value the temporary item holds. */
function replaceOriginal(api: KeychainApi, service: string, account: string, temp: string, value: string): void {
  if (present(api, service, account)) remove(api, service, account)
  create(api, service, account, value)
  if (readLocked(api, service, account) !== value) fail(`${account} did not read back equal; the value stays in ${temp}`)
  remove(api, service, temp)
}

/** A run cut short: finish it from the temporary item. True when there was one. */
function finishCutShort(api: KeychainApi, service: string, account: string, temp: string): boolean {
  if (!present(api, service, temp)) return false
  if (present(api, service, account)) {
    // Locked to this program: made by the replace, or written since by the store, so it holds the newer value.
    // Otherwise cut before the replace: the original still holds the value and the move starts over.
    if (api.trustsOnlySelf(service, account) === true) readLocked(api, service, account)
    remove(api, service, temp)
    return true
  }
  // Cut between deleting the original and making it again: only the temporary item holds the value.
  replaceOriginal(api, service, account, temp, readLocked(api, service, temp))
  return true
}

export function migrateItem(api: KeychainApi, legacy: SecurityRunner, service: string, account: string): MigrateResult {
  const temp = lockingAccount(account)
  try {
    const resumed = finishCutShort(api, service, account, temp)
    if (api.trustsOnlySelf(service, account) === true) return resumed ? 'moved' : 'already-locked'
    if (!present(api, service, account)) return 'absent'
    const value = readOriginal(api, legacy, service, account)
    create(api, service, temp, value)
    if (readLocked(api, service, temp) !== value) {
      remove(api, service, temp)
      return fail(`the locked copy of ${account} did not read back equal; the original is unchanged`)
    }
    replaceOriginal(api, service, account, temp, value)
    return 'moved'
  } catch (error: unknown) {
    if (error instanceof Stop) return { failed: error.message }
    throw error
  }
}

export interface MigrateOutcome {
  account: string
  result: MigrateResult
}

export function migrateAll(api: KeychainApi, legacy: SecurityRunner, service: string, accounts: readonly string[]): MigrateOutcome[] {
  return accounts.map((account) => ({ account, result: migrateItem(api, legacy, service, account) }))
}

/** Whether install has anything to do for this account: an item not locked to this program, or a temporary one left behind. */
export function needsLocking(api: KeychainApi, service: string, account: string): boolean {
  const leftover = api.exists(service, lockingAccount(account))
  if (leftover !== false) return true
  const found = api.exists(service, account)
  if (found === false) return false
  if (found !== true) return true
  return api.trustsOnlySelf(service, account) !== true
}

/** Every account Kinfold may keep in the Keychain: its own keys, the providers' default refs, and any ref an observer names. */
export function keychainAccounts(namedRefs: readonly (string | null)[] = []): string[] {
  const named = namedRefs.filter((ref): ref is string => ref !== null)
  return [...new Set([...SYSTEM_CREDENTIAL_REFS, ...Object.values(DEFAULT_CREDENTIAL_REFS), OPENAI_COMPATIBLE_CREDENTIAL_REF, CLAUDE_TOKEN_REF, ...named])]
}

/**
 * The items locked to some Kinfold program: present and not readable by the
 * `security` tool. A new program needs the user's approval for each of these.
 * Reads access lists only.
 */
export function lockedAccounts(api: KeychainApi, service: string, accounts: readonly string[]): string[] {
  if (!api.locks) return []
  return accounts.filter((account) => api.exists(service, account) === true && api.trustsSecurityTool(service, account) === false)
}

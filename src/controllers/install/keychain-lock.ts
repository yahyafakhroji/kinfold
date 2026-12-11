// `kinfold install` moves each Kinfold keychain item to the locked form, so
// only this program reads it without a dialog, and `kinfold status` says how
// far that got. macOS only, and only in a compiled program: a checkout run is
// bun, which would then be the trusted program for every script it runs.

import type { Action } from '../../resources/install-plan/action'
import { type InstallEnv, errorMessage, platformOf } from '../../resources/install-plan/env'
import { CLAUDE_TOKEN_REF, DEFAULT_CREDENTIAL_REFS, OPENAI_COMPATIBLE_CREDENTIAL_REF } from '../../resources/observer/settings'
import { KEYCHAIN_SERVICE, SYSTEM_CREDENTIAL_REFS } from '../../resources/secrets/credentials'
import { migrateItem, needsLocking } from '../../resources/secrets/stores/keychain-migrate'
import { readKeyStore } from './key-store-choice'
import type { StepNote } from './plan'

/** Every account Kinfold may keep in the Keychain: its own keys, the providers' default refs, and any ref an observer names. */
export function keychainAccounts(namedRefs: readonly (string | null)[] = []): string[] {
  const named = namedRefs.filter((ref): ref is string => ref !== null)
  return [...new Set([...SYSTEM_CREDENTIAL_REFS, ...Object.values(DEFAULT_CREDENTIAL_REFS), OPENAI_COMPATIBLE_CREDENTIAL_REF, CLAUDE_TOKEN_REF, ...named])]
}

/** Whether this run locks items: the Keychain is the store and this program can be the one they trust. */
function locking(env: InstallEnv): boolean {
  if (platformOf(env).os !== 'macos' || !env.keychain.locks) return false
  const read = readKeyStore(env)
  return read.ok && read.store?.kind === 'keychain'
}

export function describeLockKeychainItem(account: string): string {
  return `lock keychain item ${account} to this program`
}

/** One action per item not yet locked to this program. Reads access lists only, never a value. */
export function keychainLockActions(env: InstallEnv, accounts: readonly string[]): Action[] {
  if (!locking(env)) return []
  return accounts.filter((account) => needsLocking(env.keychain, KEYCHAIN_SERVICE, account)).map((account): Action => ({ kind: 'lock-keychain-item', account }))
}

/** A failure keeps the original item and the install goes on: the item still holds its value. */
export function lockKeychainItem(env: InstallEnv, account: string): StepNote | undefined {
  const result = migrateItem(env.keychain, env.security, KEYCHAIN_SERVICE, account)
  if (result === 'moved') return undefined
  if (result === 'already-locked') return { kept: `${account} was already locked to this program` }
  if (result === 'absent') return { kept: `there is no ${account} item` }
  return { kept: `${account} not locked: ${result.failed}; nothing was lost, run kinfold install again` }
}

/** `kinfold status` on macOS: how many items only this program reads, and which still need install or approval. Never shows a dialog. */
export function keychainLockStatusLines(env: InstallEnv, accounts: readonly string[]): string[] {
  if (platformOf(env).os !== 'macos') return []
  const read = readKeyStore(env)
  if (!read.ok || read.store?.kind !== 'keychain') return []
  if (!env.keychain.locks) return ['keychain: items are not locked to Kinfold when it runs from a checkout (bun would be the trusted program)']
  const api = env.keychain
  api.setInteraction(false)
  const locked: string[] = []
  const notLocked: string[] = []
  const needsApproval: string[] = []
  try {
    for (const account of accounts) {
      if (api.exists(KEYCHAIN_SERVICE, account) !== true) continue
      if (api.trustsOnlySelf(KEYCHAIN_SERVICE, account) === true) {
        locked.push(account)
        continue
      }
      if (api.trustsSecurityTool(KEYCHAIN_SERVICE, account) === true) {
        notLocked.push(account)
        continue
      }
      // Locked to another Kinfold: readable only once the user allowed this one.
      const found = api.find(KEYCHAIN_SERVICE, account)
      ;(found.status === 'ok' ? notLocked : needsApproval).push(account)
    }
  } catch (error: unknown) {
    return [`keychain: lock state unknown (${errorMessage(error)})`]
  }
  return [
    ...(needsApproval.length > 0 ? [`keychain: needs approval for ${needsApproval.join(', ')} (run kinfold update or kinfold install in a terminal)`] : []),
    ...(notLocked.length > 0 ? [`keychain: ${notLocked.join(', ')} not locked yet (run kinfold install)`] : []),
    ...(needsApproval.length === 0 && notLocked.length === 0 ? [`keychain: ${locked.length} items locked to this program`] : []),
  ]
}

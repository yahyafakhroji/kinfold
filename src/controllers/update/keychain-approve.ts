// Updates on a Mac whose keychain items are locked to Kinfold. An ad-hoc
// signed program is trusted by its code hash, so a new release is a new
// program to macOS, and its first read of each item asks for the login
// password. `kinfold update` collects those answers first: the downloaded
// program, still at its temporary path, reads every locked item
// (`__keychain-approve`) before anything is stopped or replaced. A cancel
// leaves the old program installed and trusted. Runs with nobody at the Mac
// (automatic, the dashboard's button) wait for `kinfold update` instead.

import { getObserverSettings } from '../install/daemon-client'
import { type InstallEnv, platformOf } from '../../resources/install-plan/env'
import { KEYCHAIN_SERVICE, assertCredentialRef } from '../../resources/secrets/credentials'
import { keychainAccounts, lockedAccounts } from '../../resources/secrets/stores/keychain-migrate'
import type { KeychainApi } from '../../resources/secrets/stores/security-framework'
import { keyStoreOf } from '../install/key-store-choice'

export { NEEDS_TERMINAL, approvalNotice } from './keychain-text'

export const APPROVE_COMMAND = '__keychain-approve'

/** The refs observers name, from the running daemon; none when it cannot say. */
async function namedRefs(env: InstallEnv): Promise<(string | null)[]> {
  const read = await getObserverSettings(env)
  return read.ok ? read.view.rows.flatMap((row) => [row.credentialRef, row.fallback?.credentialRef ?? null]) : []
}

/** The items a new program must be allowed to read: empty off macOS, in a checkout run, or with nothing locked yet. */
export async function keychainApprovals(env: InstallEnv): Promise<string[]> {
  if (platformOf(env).os !== 'macos' || !env.keychain.locks) return []
  let store
  try {
    store = keyStoreOf(env)
  } catch {
    return []
  }
  if (store?.kind !== 'keychain') return []
  return lockedAccounts(env.keychain, KEYCHAIN_SERVICE, keychainAccounts(await namedRefs(env)))
}

/**
 * `<new program> __keychain-approve <account>...`: reads each item with
 * dialogs allowed, so macOS asks once for each and Always Allow adds this
 * program. Stops at the first item not read; exit 0 only when every one was.
 */
export function runKeychainApprove(accounts: readonly string[], api: KeychainApi, out: (line: string) => void): number {
  api.setInteraction(true)
  for (const account of accounts) {
    try {
      assertCredentialRef(account)
    } catch {
      out(`kinfold update: ${JSON.stringify(account)} is not a keychain item name; nothing was read`)
      return 1
    }
    const found = api.find(KEYCHAIN_SERVICE, account)
    if (found.status === 'ok' || found.status === 'missing') continue
    out(found.status === 'needs-approval'
      ? `kinfold update: macOS did not allow the new Kinfold to read ${account}`
      : `kinfold update: could not read ${account} (code ${found.code})`)
    return 1
  }
  return 0
}

/** Runs the downloaded program's approvals on this terminal; resolves with its exit code. */
export async function spawnApprove(program: string, dataDir: string, accounts: readonly string[]): Promise<number> {
  const child = Bun.spawn([program, '--data-dir', dataDir, APPROVE_COMMAND, ...accounts], { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' })
  return child.exited
}

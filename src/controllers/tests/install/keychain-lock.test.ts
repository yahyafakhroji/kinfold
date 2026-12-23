import { afterEach, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { ITEM_NOT_FOUND_EXIT, type SecurityRunner } from '../../../resources/secrets/stores/keychain'
import { type FakeKeychain, fakeKeychainApi, itemKey } from '../../../resources/tests/secrets/stores/fake-keychain.test-support'
import { EXIT_OK, install } from '../../install/install'
import { putObserverSettings } from '../../install/daemon-client'
import { keychainAccounts, keychainLockStatusLines } from '../../install/keychain-lock'
import { status } from '../../install/status'
import { keychainApprovals } from '../../update/keychain-approve'
import { RESTART_SESSIONS } from '../../update/keychain-text'
import { readInstallRecord } from '../../../resources/install-plan/setup/record'
import { type FakeWorld, YES, createWorld, snapshotTree } from './test-support'
import { posixOnly } from '../../../../test/platform-guards'

let world: FakeWorld | null = null
afterEach(async () => {
  await world?.cleanup()
  world = null
})

const MASTER = randomBytes(32).toString('hex')
const OPENROUTER = 'sk-or-v1-TESTONLY0123456789abcdefFAKE'

/** `security` over the fake's items written the old way; a locked one would bring up a dialog, so asking for it fails the test. */
function securityOver(keychain: FakeKeychain): SecurityRunner {
  return ({ args }) => {
    const service = args[args.indexOf('-s') + 1] ?? ''
    const item = keychain.items.get(itemKey(service, args[args.indexOf('-a') + 1] ?? ''))
    if (item === undefined) return { exitCode: ITEM_NOT_FOUND_EXIT, stdout: '' }
    if (args.includes('-w') && item.locked) throw new Error('security asked for a locked item')
    return { exitCode: 0, stdout: args.includes('-w') ? `${item.value}\n` : '' }
  }
}

/** A Mac install from before the lock: hmac-master and openrouter written the old way, through `security`. */
function lockingWorld(): { w: FakeWorld; keychain: FakeKeychain } {
  const w = createWorld({ claudeVersion: '2.1.310 (Claude Code)' })
  world = w
  const keychain = fakeKeychainApi()
  keychain.items.set(itemKey('kinfold', 'hmac-master'), { value: MASTER, locked: false })
  keychain.items.set(itemKey('kinfold', 'openrouter'), { value: OPENROUTER, locked: false })
  w.env = { ...w.env, keychain: keychain.api, security: securityOver(keychain) }
  return { w, keychain }
}

posixOnly('POSIX paths')('dry run lists one lock step per item not yet locked, and changes nothing', async () => {
  const { w, keychain } = lockingWorld()
  const before = snapshotTree(w.home)
  expect(await install(w.env, { ...YES, dryRun: true })).toBe(EXIT_OK)
  expect(snapshotTree(w.home)).toEqual(before)
  const plan = w.out.join('\n')
  expect(plan).toContain('lock keychain item hmac-master to this program')
  expect(plan).toContain('lock keychain item openrouter to this program')
  expect(plan).not.toContain('lock keychain item db-key ')
  expect(keychain.calls.some((call) => /^(createLocked|remove|find) /.test(call))).toBe(false)
  expect(plan).not.toContain(MASTER)
  expect(plan).not.toContain(OPENROUTER)
})

posixOnly('POSIX paths')('install locks each item, keeping its value, and status counts them', async () => {
  const { w, keychain } = lockingWorld()
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(keychain.items.get(itemKey('kinfold', 'hmac-master'))).toEqual({ value: MASTER, locked: true })
  expect(keychain.items.get(itemKey('kinfold', 'openrouter'))).toEqual({ value: OPENROUTER, locked: true })
  expect([...keychain.items.keys()].some((key) => key.endsWith('.locking'))).toBe(false)
  expect(w.out.some((line) => /lock keychain item hmac-master to this program {2}\[done\]$/.test(line))).toBe(true)
  w.out.length = 0
  await status(w.env)
  // db-key too: the install made the store's key locked from the start.
  expect(w.out).toContain('keychain: 3 items locked to this program')
  expect(keychain.interaction).toContain(false)
  w.out.length = 0
  expect(await install(w.env, { ...YES, dryRun: true })).toBe(EXIT_OK)
  expect(w.out.join('\n')).not.toContain('lock keychain item')
})

posixOnly('POSIX paths')('an install that moves items says to restart open agent sessions, records it for the notice, and says it once', async () => {
  const { w } = lockingWorld()
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(w.out).toContain(RESTART_SESSIONS)
  const movedAt = readInstallRecord(w.dataDir)?.keychainMovedAt
  expect(movedAt).toBeNumber()
  w.out.length = 0
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(w.out).not.toContain(RESTART_SESSIONS)
  expect(readInstallRecord(w.dataDir)?.keychainMovedAt).toBe(movedAt)
})

posixOnly('POSIX paths')('a first install has nothing to move, so it says nothing about sessions', async () => {
  const w = createWorld({ claudeVersion: '2.1.310 (Claude Code)' })
  world = w
  w.env = { ...w.env, keychain: fakeKeychainApi().api }
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(w.out).not.toContain(RESTART_SESSIONS)
  expect(readInstallRecord(w.dataDir)?.keychainMovedAt).toBeUndefined()
})

posixOnly('POSIX paths')('a lock that fails keeps the item and the install goes on', async () => {
  const { w, keychain } = lockingWorld()
  keychain.failNext('createLocked', -61)
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(w.out).toContain('     hmac-master not locked: could not write hmac-master.locking (code -61); nothing was lost, run kinfold install again')
  expect(keychain.items.get(itemKey('kinfold', 'hmac-master'))).toEqual({ value: MASTER, locked: false })
})

test('status names items not locked yet and items that need approval, without a dialog', () => {
  const { w, keychain } = lockingWorld()
  keychain.items.set(itemKey('kinfold', 'db-key'), { value: 'k'.repeat(64), locked: true })
  keychain.needsApproval.add(itemKey('kinfold', 'db-key'))
  expect(keychainLockStatusLines(w.env, keychainAccounts())).toEqual([
    'keychain: needs approval for db-key (run kinfold update or kinfold install in a terminal)',
    'keychain: hmac-master, openrouter not locked yet (run kinfold install)',
  ])
  expect(keychain.interaction).toEqual([false])
})

test('a checkout run locks nothing and status says why; other systems print nothing', async () => {
  const w = createWorld({ claudeVersion: '2.1.310 (Claude Code)', keychainRefs: ['openrouter'] })
  world = w
  expect(keychainLockStatusLines(w.env, keychainAccounts())).toEqual(['keychain: items are not locked to Kinfold when it runs from a checkout (bun would be the trusted program)'])
  expect(await install(w.env, { ...YES, dryRun: true })).toBe(EXIT_OK)
  expect(w.out.join('\n')).not.toContain('lock keychain item')
  expect(keychainLockStatusLines({ ...w.env, platform: 'linux' }, keychainAccounts())).toEqual([])
})

test('the accounts are Kinfold keys, provider defaults and refs observers name, once each', () => {
  const accounts = keychainAccounts(['openrouter', 'my-key', null])
  expect(accounts.slice(0, 5)).toEqual(['hmac-master', 'hmac-legacy', 'db-key', 'db-key-next', 'db-key-replaced'])
  expect(accounts).toContain('my-key')
  expect(accounts.filter((account) => account === 'openrouter')).toHaveLength(1)
})

posixOnly('POSIX paths')('the key a saved fallback names is locked by install and approved by update', async () => {
  const { w, keychain } = lockingWorld()
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  keychain.items.set(itemKey('kinfold', 'my-backup-key'), { value: OPENROUTER, locked: false })
  await putObserverSettings(w.env, { host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, fallback: { provider: 'openrouter', model: 'a/b', credentialRef: 'my-backup-key' } })
  w.out.length = 0
  await status(w.env)
  expect(w.out).toContain('keychain: my-backup-key not locked yet (run kinfold install)')
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(keychain.items.get(itemKey('kinfold', 'my-backup-key'))).toEqual({ value: OPENROUTER, locked: true })
  expect(await keychainApprovals(w.env)).toContain('my-backup-key')
})

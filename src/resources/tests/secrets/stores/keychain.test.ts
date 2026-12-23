import { expect, test } from 'bun:test'
import type { KeyStoreDeps } from '../../../secrets/key-store'
import { runKeyStoreContract } from '../../../secrets/stores/contract'
import {
  ITEM_NOT_FOUND_EXIT,
  KeychainApprovalError,
  type SecurityInvocation,
  type SecurityRunner,
  createKeychainStore,
  defaultKeychainApi,
  keychainModule,
} from '../../../secrets/stores/keychain'
import { ERR_AUTH_FAILED, ERR_INTERACTION_NOT_ALLOWED, ERR_ITEM_NOT_FOUND, ERR_USER_CANCELED, type KeychainApi, findStatusOf } from '../../../secrets/stores/security-framework'
import { KEY_STORE_MODULES, candidateKeyStores, openKeyStore } from '../../../secrets/stores/select'
import { fakeKeychainApi, itemKey } from './fake-keychain.test-support'

const VALUE = 'keychain-value-0123456789abcdef'

/** A `security` tool with nothing under the old service, every call recorded. */
function emptyLegacy(calls: SecurityInvocation[] = []): SecurityRunner {
  return (invocation) => (calls.push(invocation), { exitCode: ITEM_NOT_FOUND_EXIT, stdout: '' })
}

runKeyStoreContract('keychain over Security.framework', () => {
  const keychain = fakeKeychainApi()
  const store = createKeychainStore(keychain.api, emptyLegacy())
  // Every call fails, and the old service echoes the value as its output, so a leak would show.
  const failing: KeychainApi = {
    ...keychain.api,
    find: () => ({ status: 'error', code: -50 }),
    exists: () => ({ code: -50 }),
    createLocked: () => ({ ok: false, code: -50 }),
    remove: () => ({ code: -50 }),
  }
  return { store, observed: () => keychain.calls, failing: () => createKeychainStore(failing, () => ({ exitCode: 51, stdout: VALUE })) }
})

test('set removes the item and makes it again locked to this program, so no old access list survives', () => {
  const keychain = fakeKeychainApi()
  keychain.items.set(itemKey('kinfold', 'openrouter'), { value: 'old', locked: false })
  createKeychainStore(keychain.api, emptyLegacy()).set('openrouter', VALUE)
  expect(keychain.calls).toEqual(['remove kinfold openrouter', 'createLocked kinfold openrouter', 'remove kinfold openrouter.locking'])
  expect(keychain.items.get(itemKey('kinfold', 'openrouter'))).toEqual({ value: VALUE, locked: true })
})

test('create never replaces and makes a locked item when there is none', () => {
  const keychain = fakeKeychainApi()
  const store = createKeychainStore(keychain.api, emptyLegacy())
  expect(store.create('db-key', VALUE)).toBe(true)
  expect(store.create('db-key', 'other')).toBe(false)
  expect(keychain.items.get(itemKey('kinfold', 'db-key'))).toEqual({ value: VALUE, locked: true })
  expect(keychain.calls.filter((call) => call.startsWith('createLocked'))).toHaveLength(1)
})

test('a read macOS wants approved throws KeychainApprovalError naming the account, never the value', () => {
  const keychain = fakeKeychainApi()
  keychain.items.set(itemKey('kinfold', 'db-key'), { value: VALUE, locked: true })
  keychain.needsApproval.add(itemKey('kinfold', 'db-key'))
  const legacyCalls: SecurityInvocation[] = []
  const store = createKeychainStore(keychain.api, emptyLegacy(legacyCalls))
  let caught: unknown = null
  try {
    store.get('db-key')
  } catch (error: unknown) {
    caught = error
  }
  expect(caught).toBeInstanceOf(KeychainApprovalError)
  expect((caught as Error).message).toBe('keychain: macOS needs your approval before Kinfold can read db-key; run kinfold update or kinfold install in a terminal')
  expect((caught as Error).message).not.toContain(VALUE)
  // Never "missing": the old service is not asked, so no fallback can stand in for the locked item.
  expect(legacyCalls).toEqual([])
  expect(store.exists('db-key')).toBe(true)
})

test('a missing item falls back to the pre-rename service through security, and other failures never do', () => {
  const keychain = fakeKeychainApi()
  const calls: SecurityInvocation[] = []
  const legacy: SecurityRunner = (invocation) => (calls.push(invocation), { exitCode: 0, stdout: 'legacy-value\n' })
  const store = createKeychainStore(keychain.api, legacy)
  expect(store.get('db-key')).toBe('legacy-value')
  expect(calls.map((call) => call.args)).toEqual([['find-generic-password', '-s', 'shared-agent-memory', '-a', 'db-key', '-w']])
  keychain.failNext('find', -25291)
  expect(() => store.get('db-key')).toThrow('keychain lookup failed (code -25291)')
  expect(calls).toHaveLength(1)
})

test('no value appears in any recorded call or error', () => {
  const keychain = fakeKeychainApi()
  const store = createKeychainStore(keychain.api, emptyLegacy())
  store.set('openrouter', VALUE)
  expect(store.get('openrouter')).toBe(VALUE)
  keychain.failNext('createLocked', -61)
  expect(() => store.set('openrouter', VALUE)).toThrow('keychain write failed (code -61)')
  for (const line of keychain.calls) expect(line).not.toContain(VALUE)
})

test('the locked store describes its writes without the security tool', () => {
  const store = createKeychainStore(fakeKeychainApi().api, emptyLegacy())
  expect(store.describeSet('openrouter')).toBe('keychain: replace the item with service kinfold and account openrouter by one only this Kinfold program can read (value <hidden>)')
  expect(store.describeEntry('db-key')).toBe('the Keychain item with service kinfold and account db-key')
})

test('the keychain module opens over deps.keychain on macOS only; linux and windows are unchanged', () => {
  const keychain = fakeKeychainApi()
  const deps: KeyStoreDeps = { platform: { os: 'macos', wsl: false, node: 'darwin' }, homeDir: '/h', dataDir: '/h/.kinfold', envVars: {}, keychain: keychain.api, security: emptyLegacy() }
  const store = openKeyStore('keychain', deps)
  store.set('openrouter', VALUE)
  expect(keychain.calls).toEqual(['remove kinfold openrouter', 'createLocked kinfold openrouter', 'remove kinfold openrouter.locking'])
  expect(KEY_STORE_MODULES.keychain).toBe(keychainModule)
  expect(candidateKeyStores({ os: 'macos', wsl: false, node: 'darwin' })).toEqual(['keychain'])
  expect(candidateKeyStores({ os: 'linux', wsl: false, node: 'linux' })).toEqual(['libsecret', 'key-file'])
  expect(candidateKeyStores({ os: 'windows', wsl: false, node: 'win32' })).toEqual(['credential-manager'])
})

test('a compiled program on macOS uses Security.framework; a checkout run and other systems keep the security tool', () => {
  const run = emptyLegacy()
  expect(defaultKeychainApi(run, true, 'macos').locks).toBe(true)
  expect(defaultKeychainApi(run, false, 'macos').locks).toBe(false)
  expect(defaultKeychainApi(run, true, 'linux').locks).toBe(false)
})

test('approval codes read as needs-approval, not found as missing, anything else as an error', () => {
  expect(findStatusOf(ERR_ITEM_NOT_FOUND)).toBe('missing')
  for (const code of [ERR_AUTH_FAILED, ERR_USER_CANCELED, ERR_INTERACTION_NOT_ALLOWED]) expect(findStatusOf(code)).toBe('needs-approval')
  expect(findStatusOf(-25291)).toBe('error')
})

test('an item still written the old way is read through security, which it trusts, so no dialog shows before install moves it', () => {
  const keychain = fakeKeychainApi()
  keychain.items.set(itemKey('kinfold', 'db-key'), { value: 'old-way-value', locked: false })
  // Through the API this program would need the user's yes for it.
  keychain.needsApproval.add(itemKey('kinfold', 'db-key'))
  const calls: SecurityInvocation[] = []
  const security: SecurityRunner = (invocation) => (calls.push(invocation), { exitCode: 0, stdout: 'old-way-value\n' })
  expect(createKeychainStore(keychain.api, security).get('db-key')).toBe('old-way-value')
  expect(keychain.calls.filter((call) => call.startsWith('find'))).toEqual([])
  expect(calls.map((call) => call.args)).toEqual([['find-generic-password', '-s', 'kinfold', '-a', 'db-key', '-w']])
})

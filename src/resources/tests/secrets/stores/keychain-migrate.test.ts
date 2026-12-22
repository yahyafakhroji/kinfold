import { expect, test } from 'bun:test'
import { ITEM_NOT_FOUND_EXIT, type SecurityRunner, createKeychainStore } from '../../../secrets/stores/keychain'
import { migrateAll, migrateItem, needsLocking } from '../../../secrets/stores/keychain-migrate'
import type { KeychainApi } from '../../../secrets/stores/security-framework'
import { type FakeKeychain, fakeKeychainApi, itemKey } from './fake-keychain.test-support'

const SERVICE = 'kinfold'
const VALUE = 'db-key-value-0123456789abcdef0123456789abcdef'
const KEY = itemKey(SERVICE, 'db-key')
const TEMP = itemKey(SERVICE, 'db-key.locking')

/** `security` reading the fake's items written the old way, as the real tool reads items that trust it. */
function securityOver(keychain: FakeKeychain, calls: string[] = []): SecurityRunner {
  return ({ args }) => {
    calls.push(args.join(' '))
    const service = args[args.indexOf('-s') + 1] ?? ''
    const item = keychain.items.get(itemKey(service, args[args.indexOf('-a') + 1] ?? ''))
    if (item === undefined) return { exitCode: ITEM_NOT_FOUND_EXIT, stdout: '' }
    // A locked item would bring up the dialog for `security`; the migration must never ask it.
    if (item.locked) throw new Error('security asked for a locked item')
    return { exitCode: 0, stdout: `${item.value}\n` }
  }
}

function oldWayItem(): FakeKeychain {
  const keychain = fakeKeychainApi()
  keychain.items.set(KEY, { value: VALUE, locked: false })
  return keychain
}

class Crash extends Error {}

/** The fake, except the process dies at the given call (counted from 1 among calls equal to `line`). */
function crashingAt(keychain: FakeKeychain, line: string, nth = 1): KeychainApi {
  let seen = 0
  const guard = <A extends unknown[], R>(name: string, call: (...args: A) => R) => (...args: A): R => {
    if (`${name} ${(args as unknown[]).slice(0, 2).join(' ')}` === line && ++seen === nth) throw new Crash(line)
    return call(...args)
  }
  const api = keychain.api
  return {
    ...api,
    find: guard('find', api.find),
    exists: guard('exists', api.exists),
    createLocked: guard('createLocked', api.createLocked),
    remove: guard('remove', api.remove),
  }
}

function expectMovedOnce(keychain: FakeKeychain): void {
  expect(keychain.items.get(KEY)).toEqual({ value: VALUE, locked: true })
  expect(keychain.items.has(TEMP)).toBe(false)
}

test('an item written the old way moves in five steps and is read through security without a dialog', () => {
  const keychain = oldWayItem()
  const securityCalls: string[] = []
  expect(migrateItem(keychain.api, securityOver(keychain, securityCalls), SERVICE, 'db-key')).toBe('moved')
  expectMovedOnce(keychain)
  expect(securityCalls).toEqual(['find-generic-password -s kinfold -a db-key -w'])
  expect(keychain.calls.filter((call) => /^(createLocked|remove|find) /.test(call))).toEqual([
    'createLocked kinfold db-key.locking',
    'find kinfold db-key.locking',
    'remove kinfold db-key',
    'createLocked kinfold db-key',
    'find kinfold db-key',
    'remove kinfold db-key.locking',
  ])
  for (const call of [...keychain.calls, ...securityCalls]) expect(call).not.toContain(VALUE)
})

for (const [name, line] of [
  ['after the temporary write', 'find kinfold db-key.locking'],
  ['after the read-back', 'remove kinfold db-key'],
  ['between deleting the original and making it again', 'createLocked kinfold db-key'],
  ['after the replace', 'find kinfold db-key'],
  ['before the temporary delete', 'remove kinfold db-key.locking'],
] as const) {
  test(`a move cut short ${name} is finished by the next run, with one item holding the value`, () => {
    const keychain = oldWayItem()
    const legacy = securityOver(keychain)
    expect(() => migrateItem(crashingAt(keychain, line), legacy, SERVICE, 'db-key')).toThrow(Crash)
    // Meanwhile the store still reads the value, preferring the locked copy.
    expect(createKeychainStore(keychain.api, legacy).get('db-key')).toBe(VALUE)
    expect(createKeychainStore(keychain.api, legacy).exists('db-key')).toBe(true)
    expect(needsLocking(keychain.api, SERVICE, 'db-key')).toBe(true)
    expect(migrateItem(keychain.api, legacy, SERVICE, 'db-key')).toBe('moved')
    expectMovedOnce(keychain)
    expect(migrateItem(keychain.api, legacy, SERVICE, 'db-key')).toBe('already-locked')
  })
}

test('while the copy exists and the original needs approval, reads take the locked copy', () => {
  const keychain = oldWayItem()
  keychain.needsApproval.add(KEY)
  keychain.items.set(TEMP, { value: VALUE, locked: true })
  expect(createKeychainStore(keychain.api, securityOver(keychain)).get('db-key')).toBe(VALUE)
})

test('a read-back that does not match leaves the original alone and reports failed', () => {
  const keychain = oldWayItem()
  const api: KeychainApi = {
    ...keychain.api,
    find: (service, account) => (account === 'db-key.locking' ? { status: 'ok', value: 'something-else' } : keychain.api.find(service, account)),
  }
  const result = migrateItem(api, securityOver(keychain), SERVICE, 'db-key')
  expect(result).toEqual({ failed: 'the locked copy of db-key did not read back equal; the original is unchanged' })
  expect(keychain.items.get(KEY)).toEqual({ value: VALUE, locked: false })
  expect(keychain.items.has(TEMP)).toBe(false)
})

test('a failed temporary write leaves the original and names the code, never the value', () => {
  const keychain = oldWayItem()
  keychain.failNext('createLocked', -61)
  const result = migrateItem(keychain.api, securityOver(keychain), SERVICE, 'db-key')
  expect(result).toEqual({ failed: 'could not write db-key.locking (code -61)' })
  expect(keychain.items.get(KEY)).toEqual({ value: VALUE, locked: false })
  expect(JSON.stringify(result)).not.toContain(VALUE)
})

test('an item locked to another Kinfold that macOS has not allowed fails without touching it', () => {
  const keychain = fakeKeychainApi()
  keychain.items.set(KEY, { value: VALUE, locked: true })
  keychain.needsApproval.add(KEY)
  const result = migrateItem(keychain.api, securityOver(keychain), SERVICE, 'db-key')
  expect(result).toEqual({ failed: 'macOS did not allow Kinfold to read db-key (code -25293)' })
  expect(keychain.items.get(KEY)).toEqual({ value: VALUE, locked: true })
  expect(keychain.calls.some((call) => call.startsWith('createLocked'))).toBe(false)
})

test('an item already locked to this program and a missing one are left alone', () => {
  const keychain = fakeKeychainApi()
  keychain.items.set(KEY, { value: VALUE, locked: true })
  const legacy = securityOver(keychain)
  expect(migrateAll(keychain.api, legacy, SERVICE, ['db-key', 'hmac-master'])).toEqual([
    { account: 'db-key', result: 'already-locked' },
    { account: 'hmac-master', result: 'absent' },
  ])
  expect(keychain.calls.some((call) => /^(createLocked|remove) /.test(call))).toBe(false)
  expect(needsLocking(keychain.api, SERVICE, 'db-key')).toBe(false)
  expect(needsLocking(keychain.api, SERVICE, 'hmac-master')).toBe(false)
})

const NEW_VALUE = 'db-key-value-fedcba9876543210fedcba9876543210'

for (const [name, line] of [
  ['between deleting the original and making it again', 'createLocked kinfold db-key'],
  ['before the temporary delete', 'remove kinfold db-key.locking'],
] as const) {
  test(`a key written after a move cut short ${name} survives the next run`, () => {
    const keychain = oldWayItem()
    const legacy = securityOver(keychain)
    expect(() => migrateItem(crashingAt(keychain, line), legacy, SERVICE, 'db-key')).toThrow(Crash)
    // As rekey, encrypt and key recover write the key.
    createKeychainStore(keychain.api, legacy).set('db-key', NEW_VALUE)
    expect(keychain.items.has(TEMP)).toBe(false)
    expect(migrateItem(keychain.api, legacy, SERVICE, 'db-key')).toBe('already-locked')
    expect(keychain.items.get(KEY)).toEqual({ value: NEW_VALUE, locked: true })
  })
}

test('an original locked to this program wins over a copy left behind, which is dropped', () => {
  const keychain = fakeKeychainApi()
  keychain.items.set(KEY, { value: NEW_VALUE, locked: true })
  keychain.items.set(TEMP, { value: VALUE, locked: true })
  expect(migrateItem(keychain.api, securityOver(keychain), SERVICE, 'db-key')).toBe('moved')
  expect(keychain.items.get(KEY)).toEqual({ value: NEW_VALUE, locked: true })
  expect(keychain.items.has(TEMP)).toBe(false)
})

test('a key deleted after a move cut short stays deleted', () => {
  const keychain = oldWayItem()
  const legacy = securityOver(keychain)
  expect(() => migrateItem(crashingAt(keychain, 'createLocked kinfold db-key'), legacy, SERVICE, 'db-key')).toThrow(Crash)
  const store = createKeychainStore(keychain.api, legacy)
  // As decrypt removes the key.
  expect(store.delete('db-key')).toBe(true)
  expect(store.exists('db-key')).toBe(false)
  expect(store.get('db-key')).toBeNull()
  expect(migrateItem(keychain.api, legacy, SERVICE, 'db-key')).toBe('absent')
})

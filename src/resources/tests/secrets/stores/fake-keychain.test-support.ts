// An in-memory KeychainApi for tests: items by service and account, each
// either locked to this program or written the old way, and any of them
// markable as needing the user's approval. Every call is recorded as one line
// naming the call, the service and the account, never a value.

import { ERR_AUTH_FAILED, ERR_ITEM_NOT_FOUND, type KeychainApi } from '../../../secrets/stores/security-framework'

export interface FakeKeychainItem {
  value: string
  /** Trusts only this program (made by createLocked); false for an item written the old way. */
  locked: boolean
}

export interface FakeKeychain {
  api: KeychainApi
  /** By `${service}/${account}`. */
  items: Map<string, FakeKeychainItem>
  /** Keys whose reads fail as a dialog this process may not show would. */
  needsApproval: Set<string>
  calls: string[]
  interaction: boolean[]
  /** Makes the next call of a kind fail with this code, once. */
  failNext(call: 'find' | 'exists' | 'createLocked' | 'remove', code: number): void
}

export function itemKey(service: string, account: string): string {
  return `${service}/${account}`
}

export function fakeKeychainApi(options: { locks?: boolean } = {}): FakeKeychain {
  const items = new Map<string, FakeKeychainItem>()
  const needsApproval = new Set<string>()
  const calls: string[] = []
  const interaction: boolean[] = []
  const failures = new Map<string, number>()
  const failure = (call: string): number | null => {
    const code = failures.get(call)
    if (code === undefined) return null
    failures.delete(call)
    return code
  }
  const api: KeychainApi = {
    locks: options.locks ?? true,
    find: (service, account) => {
      calls.push(`find ${service} ${account}`)
      const failed = failure('find')
      if (failed !== null) return { status: 'error', code: failed }
      const key = itemKey(service, account)
      const item = items.get(key)
      if (item === undefined) return { status: 'missing', code: ERR_ITEM_NOT_FOUND }
      if (needsApproval.has(key)) return { status: 'needs-approval', code: ERR_AUTH_FAILED }
      return { status: 'ok', value: item.value }
    },
    exists: (service, account) => {
      calls.push(`exists ${service} ${account}`)
      const failed = failure('exists')
      if (failed !== null) return { code: failed }
      return items.has(itemKey(service, account))
    },
    createLocked: (service, account, value) => {
      calls.push(`createLocked ${service} ${account}`)
      const failed = failure('createLocked')
      if (failed !== null) return { ok: false, code: failed }
      const key = itemKey(service, account)
      if (items.has(key)) return { ok: false, code: -25299 }
      items.set(key, { value, locked: api.locks })
      needsApproval.delete(key)
      return { ok: true }
    },
    remove: (service, account) => {
      calls.push(`remove ${service} ${account}`)
      const failed = failure('remove')
      if (failed !== null) return { code: failed }
      const key = itemKey(service, account)
      needsApproval.delete(key)
      return items.delete(key) ? 'removed' : 'missing'
    },
    trustsOnlySelf: (service, account) => {
      calls.push(`trustsOnlySelf ${service} ${account}`)
      if (!api.locks) return null
      const key = itemKey(service, account)
      const item = items.get(key)
      if (item === undefined) return null
      return item.locked && !needsApproval.has(key)
    },
    trustsSecurityTool: (service, account) => {
      calls.push(`trustsSecurityTool ${service} ${account}`)
      if (!api.locks) return null
      const item = items.get(itemKey(service, account))
      return item === undefined ? null : !item.locked
    },
    setInteraction: (allowed) => {
      interaction.push(allowed)
    },
  }
  return { api, items, needsApproval, calls, interaction, failNext: (call, code) => void failures.set(call, code) }
}

/** A KeychainApi that fails the test if anything calls it. */
export function forbiddenKeychainApi(): KeychainApi {
  const fail = (): never => {
    throw new Error('the keychain was called')
  }
  return { locks: true, find: fail, exists: fail, createLocked: fail, remove: fail, trustsOnlySelf: fail, trustsSecurityTool: fail, setInteraction: fail }
}

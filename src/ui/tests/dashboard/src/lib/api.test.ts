import { afterEach, expect, test } from 'bun:test'
import { ApiError, CLOSED_PATH, LOGIN_PATH, api, get, navigation, uploadFile, watchClosed } from '../../../../dashboard/src/lib/api'
import { forgetPageKey, readPageKey, savePageKey } from '../../../../dashboard/src/lib/page-key'
import { followInstall } from '../../../../dashboard/src/pages/settings/updates'

const realFetch = globalThis.fetch
const realAssign = navigation.assign
const realStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
/** What the browser keeps for this address, shared by its tabs; null is a browser that keeps nothing. */
function storage(kept: Map<string, string> | null): void {
  const refuse = (): never => { throw new Error('denied') }
  const value = kept === null
    ? { getItem: refuse, setItem: refuse, removeItem: refuse }
    : { getItem: (name: string) => kept.get(name) ?? null, setItem: (name: string, text: string) => void kept.set(name, text), removeItem: (name: string) => void kept.delete(name) }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value })
}
afterEach(() => {
  if (realStorage === undefined) Reflect.deleteProperty(globalThis, 'localStorage')
  else Object.defineProperty(globalThis, 'localStorage', realStorage)
  globalThis.fetch = realFetch
  navigation.assign = realAssign
})

function answer(status: number, body: unknown) {
  const sent: RequestInit[] = []
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push(init)
    return new Response(body === null ? null : JSON.stringify(body), { status })
  }) as unknown as typeof fetch
  const went: string[] = []
  navigation.assign = (path) => void went.push(path)
  return { sent, went }
}

const keyOf = (init: RequestInit | undefined): string | null => new Headers(init?.headers).get('x-sam-request')

test('every request carries the page key and the cookie, never a token', async () => {
  storage(new Map())
  expect(savePageKey('key-1')).toBe(true)
  const { sent } = answer(200, { ok: true })
  await api('PUT', '/data/display', { holdout: true })
  expect(sent[0]).toMatchObject({ method: 'PUT', credentials: 'same-origin', headers: { 'x-sam-request': 'key-1', 'content-type': 'application/json' } })
  expect(JSON.stringify(sent[0]!.headers)).not.toMatch(/authorization/i)
})

test('uploads, the open-or-closed check and an install being followed carry the page key too', async () => {
  storage(new Map())
  savePageKey('key-1')
  const { sent } = answer(200, { install: { version: '9.9.9', state: 'failed', message: 'x' } })
  await uploadFile('/restore/upload', new Blob(['x']))
  const stop = watchClosed(5)
  await new Promise((resolve) => setTimeout(resolve, 30))
  stop()
  const checks = sent.length
  expect(checks).toBeGreaterThan(1)
  await followInstall('9.9.9', null)
  expect(sent.length).toBeGreaterThan(checks)
  expect(sent.map(keyOf)).toEqual(sent.map(() => 'key-1'))
})

test('a reload and a second tab read the same kept key, and a new sign-in in one reaches the other', async () => {
  storage(new Map())
  savePageKey('key-1')
  const { sent } = answer(200, {})
  await get('/data/size')
  savePageKey('key-2')
  await get('/data/size')
  expect(sent.map(keyOf)).toEqual(['key-1', 'key-2'])
})

test('with no key kept, as in a browser that keeps nothing, the request goes out without one and the daemon decides', async () => {
  storage(null)
  expect(savePageKey('key-1')).toBe(false)
  expect(readPageKey()).toBeNull()
  forgetPageKey()
  const { sent, went } = answer(401, { error: 'unauthorized' })
  await expect(get('/data/size')).rejects.toThrow('You were signed out.')
  expect(keyOf(sent[0])).toBe('')
  expect(went).toEqual([LOGIN_PATH])
})

test('a closed dashboard sends the page to the closed screen; a lapsed session to the login page', async () => {
  const closed = answer(401, { error: 'dashboard closed', closed: true })
  await expect(api('GET', '/memory/overview')).rejects.toThrow('The dashboard closed.')
  expect(closed.went).toEqual([CLOSED_PATH])
  const lapsed = answer(401, { error: 'unauthorized' })
  await expect(api('GET', '/memory/overview')).rejects.toThrow('You were signed out.')
  expect(lapsed.went).toEqual([LOGIN_PATH])
})

test('a refusal keeps the daemon\'s own words, and says when the hub must do it', async () => {
  answer(409, { error: 'run this on the hub: this device uses central memory', hubOnly: true })
  const error = await api('POST', '/data/purge', {}).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(ApiError)
  expect((error as ApiError).hubOnly).toBe(true)
  expect((error as ApiError).message).toBe('run this on the hub: this device uses central memory')
})

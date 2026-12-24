import { expect, test } from 'bun:test'
import { proxyWouldRead, requireDirect } from '../../http/direct'

const PROXY = { HTTP_PROXY: 'http://proxy:3128' }

test('a Bun that honours proxy: false never hands a local request to the proxy', () => {
  expect(proxyWouldRead(PROXY, '1.4.4')).toBe(false)
  expect(proxyWouldRead(PROXY, '1.10.0')).toBe(false)
})

test('Node does only when told to read the proxy from the environment, by variable, NODE_OPTIONS or flag', () => {
  const node = (env: Record<string, string>, execArgv: string[] = []): boolean => proxyWouldRead(env, null, execArgv)
  expect(node(PROXY)).toBe(false)
  expect(node({ ...PROXY, NODE_USE_ENV_PROXY: '0' })).toBe(false)
  expect(node({ NODE_USE_ENV_PROXY: '1' })).toBe(false)
  expect(node({ ...PROXY, NODE_USE_ENV_PROXY: '1' })).toBe(true)
  expect(node({ ...PROXY, NODE_OPTIONS: '--no-warnings --use-env-proxy' })).toBe(true)
  expect(node(PROXY, ['--use-env-proxy'])).toBe(true)
  expect(node({ ...PROXY, NODE_USE_ENV_PROXY: '1', NO_PROXY: '127.0.0.1' })).toBe(false)
})

test('an older Bun does, when a proxy is set and 127.0.0.1 is not exempt', () => {
  expect(proxyWouldRead({}, '1.3.14')).toBe(false)
  expect(proxyWouldRead(PROXY, '1.3.14')).toBe(true)
  expect(proxyWouldRead({ http_proxy: 'http://proxy:3128' }, '1.3.14')).toBe(true)
  expect(proxyWouldRead({ ...PROXY, NO_PROXY: 'localhost, 127.0.0.1' }, '1.3.14')).toBe(false)
  expect(proxyWouldRead({ ...PROXY, no_proxy: '*' }, '1.3.14')).toBe(false)
  expect(proxyWouldRead({ ...PROXY, NO_PROXY: '*.corp.example,10.127.0.0.1.example' }, '1.3.14')).toBe(true)
})

test('with both spellings of the exemption set, 127.0.0.1 has to be in each: which one Bun reads is not ours to guess', () => {
  expect(proxyWouldRead({ ...PROXY, NO_PROXY: '127.0.0.1', no_proxy: 'other.example' }, '1.3.14')).toBe(true)
  expect(proxyWouldRead({ ...PROXY, NO_PROXY: 'other.example', no_proxy: '127.0.0.1' }, '1.3.14')).toBe(true)
  expect(proxyWouldRead({ ...PROXY, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' }, '1.3.14')).toBe(false)
})

test('Kinfold run from source stops on a Bun that sends its requests through a proxy, whatever NO_PROXY exempts: the hub is another address', () => {
  expect(() => requireDirect(PROXY, '1.3.14')).toThrow('HTTP_PROXY is set and Bun 1.3.14 sends requests to this machine through it; use Bun 1.4.4 or newer')
  expect(() => requireDirect({ ...PROXY, NO_PROXY: '127.0.0.1' }, '1.3.14')).toThrow('use Bun 1.4.4 or newer')
  expect(() => requireDirect({}, '1.3.14')).not.toThrow()
  expect(() => requireDirect(PROXY, '1.5.0')).not.toThrow()
})

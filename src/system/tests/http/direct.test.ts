import { expect, test } from 'bun:test'
import { proxyWouldRead } from '../../http/direct'

const PROXY = { HTTP_PROXY: 'http://proxy:3128' }

test('a Bun that honours proxy: false, or a runtime that is not Bun, never hands a local request to the proxy', () => {
  expect(proxyWouldRead(PROXY, '1.4.4')).toBe(false)
  expect(proxyWouldRead(PROXY, '1.10.0')).toBe(false)
  expect(proxyWouldRead(PROXY, undefined)).toBe(false)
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

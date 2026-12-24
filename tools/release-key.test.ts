import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isSignedRelease } from '../src/system/release-key'
import { posixOnly } from '../test/platform-guards'
import { ReleaseKeyError, newReleaseKey, signSums } from './release-key'

const SUMS = `${'a'.repeat(64)}  kinfold-darwin-arm64\n`
let dir: string
let sums: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kinfold-release-key-'))
  sums = join(dir, 'SHA256SUMS')
  writeFileSync(sums, SUMS)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

test('a new key signs a list that its public key accepts', () => {
  const file = join(dir, 'private.key')
  const publicKey = newReleaseKey(file)
  const path = signSums(sums, '0.7.0', readFileSync(file, 'utf8'), [publicKey])
  expect(path).toBe(join(dir, 'SHA256SUMS.sig'))
  expect(isSignedRelease('0.7.0', SUMS, readFileSync(path, 'utf8'), [publicKey])).toBe(true)
})

posixOnly('file modes')('the private key file is readable by its owner only', () => {
  const file = join(dir, 'private.key')
  newReleaseKey(file)
  expect(statSync(file).mode & 0o777).toBe(0o600)
})

test('an existing file is never replaced, and a key is never written inside the checkout', () => {
  const file = join(dir, 'private.key')
  writeFileSync(file, 'mine')
  expect(() => newReleaseKey(file)).toThrow()
  expect(readFileSync(file, 'utf8')).toBe('mine')
  const inside = join(import.meta.dir, 'private.key')
  expect(() => newReleaseKey(inside)).toThrow(ReleaseKeyError)
  expect(existsSync(inside)).toBe(false)
})

test('a secret that does not match a key in the program signs nothing', () => {
  const [file, other] = [join(dir, 'private.key'), join(dir, 'other.key')]
  newReleaseKey(file)
  const otherPublic = newReleaseKey(other)
  expect(() => signSums(sums, '0.7.0', readFileSync(file, 'utf8'), [otherPublic])).toThrow('does not match')
  expect(existsSync(`${sums}.sig`)).toBe(false)
})

test.each([undefined, '', 'PLANTED-SECRET'])('a missing or unreadable secret %p stops, and is never quoted', (secret) => {
  let message = ''
  try {
    signSums(sums, '0.7.0', secret, [])
  } catch (error: unknown) {
    message = String(error)
  }
  expect(message).toContain('KINFOLD_RELEASE_SIGNING_KEY')
  expect(message).not.toContain('PLANTED')
})

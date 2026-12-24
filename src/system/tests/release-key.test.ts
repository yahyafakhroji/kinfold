import { expect, test } from 'bun:test'
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { RELEASE_PUBLIC_KEYS, isSignedRelease, signedText } from '../release-key'

const SUMS = `${'a'.repeat(64)}  kinfold-darwin-arm64\n`
const pair = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return { key: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), signature: (version: string, sums: string) => sign(null, signedText(version, sums), privateKey).toString('base64') }
}

test('the program carries at least one Ed25519 release key, or no update could be installed', () => {
  expect(RELEASE_PUBLIC_KEYS.length).toBeGreaterThan(0)
  for (const key of RELEASE_PUBLIC_KEYS) expect(createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType).toBe('ed25519')
})

test('a list signed for its version by a known key is accepted, with or without a line end', () => {
  const { key, signature } = pair()
  expect(isSignedRelease('0.7.0', SUMS, signature('0.7.0', SUMS), [key])).toBe(true)
  expect(isSignedRelease('0.7.0', SUMS, `${signature('0.7.0', SUMS)}\n`, [key])).toBe(true)
})

test('during a key change either key is enough', () => {
  const [before, after] = [pair(), pair()]
  for (const signer of [before, after]) expect(isSignedRelease('0.7.0', SUMS, signer.signature('0.7.0', SUMS), [before.key, after.key])).toBe(true)
})

test('a genuine older release cannot stand in for a newer version', () => {
  const { key, signature } = pair()
  expect(isSignedRelease('0.8.0', SUMS, signature('0.7.0', SUMS), [key])).toBe(false)
})

test.each([
  ['a changed list', (s: string) => [SUMS.replace('a', 'b'), s]],
  ['an empty signature', () => [SUMS, '']],
  ['text that is no signature', () => [SUMS, '<html>404</html>']],
  ['a cut signature', (s: string) => [SUMS, s.slice(0, 40)]],
])('%s is refused', (_name, change) => {
  const { key, signature } = pair()
  const [sums, sig] = change(signature('0.7.0', SUMS))
  expect(isSignedRelease('0.7.0', sums!, sig!, [key])).toBe(false)
})

test('another key, a key that cannot be read, and no key at all are refused', () => {
  const { signature } = pair()
  for (const keys of [[pair().key], ['not a key'], []]) expect(isSignedRelease('0.7.0', SUMS, signature('0.7.0', SUMS), keys)).toBe(false)
})

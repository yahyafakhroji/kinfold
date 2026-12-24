// A throwaway release key for tests: the real private key exists only in the release environment.

import { generateKeyPairSync, sign } from 'node:crypto'
import { signedText } from '../../../system/release-key'

const pair = generateKeyPairSync('ed25519')

export const TEST_RELEASE_KEYS: readonly string[] = [pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')]

/** What the release workflow would put in SHA256SUMS.sig for this version and list. */
export function testSignature(version: string, sums: string): string {
  return `${sign(null, signedText(version, sums), pair.privateKey).toString('base64')}\n`
}

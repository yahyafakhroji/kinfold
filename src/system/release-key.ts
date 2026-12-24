// The keys a release is signed with. The release workflow signs SHA256SUMS
// together with the version, and install and update refuse a list no key here
// signed. A program replaced at its source on GitHub then stops the update,
// because the private key is a secret of the `release` environment and is not
// in the repository. The version is part of the signed text, so a genuine older
// release cannot be passed off as a newer one.

import { createPublicKey, verify } from 'node:crypto'

/**
 * Ed25519 public keys, base64 SPKI DER, from `bun tools/release-key.ts new`.
 * To change keys, first ship a release that lists both, signed with the old
 * one: an installed program only knows the keys it was built with.
 */
export const RELEASE_PUBLIC_KEYS: readonly string[] = ['MCowBQYDK2VwAyEA26AcaYophhkjwwlKB/0A7vjkJPUQqPIts9lVDjMFqt8=']

export const SIGNATURE_SUFFIX = '.sig'

export function signedText(version: string, sums: string): Buffer {
  return Buffer.from(`kinfold release ${version}\n${sums}`)
}

function verifies(text: Buffer, signature: Buffer, key: string): boolean {
  try {
    return verify(null, text, createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' }), signature)
  } catch {
    // A key or signature that cannot be read verifies nothing.
    return false
  }
}

/** True when one of the keys signed exactly this list for exactly this version. */
export function isSignedRelease(version: string, sums: string, signature: string, keys: readonly string[] = RELEASE_PUBLIC_KEYS): boolean {
  const bytes = Buffer.from(signature.trim(), 'base64')
  return keys.some((key) => verifies(signedText(version, sums), bytes, key))
}

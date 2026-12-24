// The release signing key, on the maintainer's side.
//   bun tools/release-key.ts new <file>                  makes a key: the private half goes to <file>, the public half is printed
//   bun tools/release-key.ts sign <SHA256SUMS> <version> writes <SHA256SUMS>.sig with the key in KINFOLD_RELEASE_SIGNING_KEY
// The public half belongs in src/system/release-key.ts. The private half is
// never printed, not even in an error.

import { type KeyObject, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { RELEASE_PUBLIC_KEYS, SIGNATURE_SUFFIX, isSignedRelease, signedText } from '../src/system/release-key'

export class ReleaseKeyError extends Error {
  override name = 'ReleaseKeyError'
}

const SECRET = 'KINFOLD_RELEASE_SIGNING_KEY'
const CHECKOUT = join(import.meta.dir, '..')
const PRIVATE_MODE = 0o600

const publicText = (key: KeyObject): string => key.export({ format: 'der', type: 'spki' }).toString('base64')

/** Writes a new private key to `path`, which must not exist, and returns the public key. */
export function newReleaseKey(path: string): string {
  const target = resolve(path)
  if (target.startsWith(`${CHECKOUT}${sep}`)) throw new ReleaseKeyError('keep the private key outside the checkout, where no commit can pick it up')
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  writeFileSync(target, `${privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')}\n`, { mode: PRIVATE_MODE, flag: 'wx' })
  return publicText(publicKey)
}

function privateKeyFrom(secret: string | undefined): KeyObject {
  if (secret === undefined || secret.trim() === '') throw new ReleaseKeyError(`${SECRET} is not set`)
  try {
    return createPrivateKey({ key: Buffer.from(secret.trim(), 'base64'), format: 'der', type: 'pkcs8' })
  } catch {
    throw new ReleaseKeyError(`${SECRET} is not a key this tool made`)
  }
}

/** Signs the list for this version, checks the result as an installed program would, and returns the signature's path. */
export function signSums(sumsPath: string, version: string, secret: string | undefined, keys: readonly string[] = RELEASE_PUBLIC_KEYS): string {
  const privateKey = privateKeyFrom(secret)
  const sums = readFileSync(sumsPath, 'utf8')
  const signature = sign(null, signedText(version, sums), privateKey).toString('base64')
  // Published with a key no program knows, the release could not be installed by anyone.
  if (!isSignedRelease(version, sums, signature, keys)) throw new ReleaseKeyError(`${SECRET} does not match a key in src/system/release-key.ts`)
  const path = `${sumsPath}${SIGNATURE_SUFFIX}`
  writeFileSync(path, `${signature}\n`)
  return path
}

function main(argv: readonly string[]): void {
  const [command, path, version] = argv
  if (command === 'new' && path !== undefined && path !== '') {
    process.stdout.write(`public key: ${newReleaseKey(path)}\n`)
    return
  }
  if (command === 'sign' && path !== undefined && version !== undefined && version !== '') {
    process.stdout.write(`signed ${signSums(path, version, process.env[SECRET])}\n`)
    return
  }
  throw new ReleaseKeyError('usage: bun tools/release-key.ts new <file> | sign <SHA256SUMS> <version>')
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2))
  } catch (error: unknown) {
    process.stderr.write(`release key: ${error instanceof Error ? error.message : 'failed'}\n`)
    process.exit(1)
  }
}

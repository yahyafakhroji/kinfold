// The secrets a daemon or an observer run opens the store with: the
// credentials and the database key, from the key store key-store.json names.

import type { CredentialProvider } from '../secrets/credentials'
import { type KeyStore, type KeyStoreDeps, credentialProviderOf } from '../secrets/key-store'
import { resolveKeyStore } from '../secrets/key-store-record'
import { type DbKeyStore, dbKeyStoreOf } from '../sqlite/keys'

/**
 * Credentials and the database key, both from the one store key-store.json
 * names. Throws the record's fixed message when the record cannot be trusted,
 * so the daemon stops before it opens memory.db or makes any key.
 */
export function daemonSecrets(dataDir: string, deps: KeyStoreDeps): { credentials: CredentialProvider; dbKeys: DbKeyStore; keyStore: KeyStore | null } {
  const store = resolveKeyStore(dataDir, deps)
  return { credentials: credentialProviderOf(store), dbKeys: dbKeyStoreOf(store), keyStore: store }
}

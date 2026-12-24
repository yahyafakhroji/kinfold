// Every test process opens stores through the sqlite3mc build in .cache/
// (bun tools/build-sqlite3mc.ts), never a data dir's lib/, and with the
// database key store off, so no test reads the real Keychain. Children get
// these only when a test passes them in `env` (Bun.spawn hands a child the
// environment the process started with).

import { afterAll } from 'bun:test'
import { DB_KEYSTORE_ENV } from '../src/resources/sqlite/keys'
import { SQLITE3MC_LIB_ENV } from '../src/resources/sqlite/library'
import { testLibraryPath } from '../src/resources/tests/sqlite/test-support'
import { canBuildApp, ensureAppBuilt } from '../src/controllers/dashboard/app-files'
import { removeTempFolders } from '../src/system/tests/fs/temp-folders.test-support'

process.env[SQLITE3MC_LIB_ENV] = testLibraryPath()
process.env[DB_KEYSTORE_ENV] = 'none'
// Any test may start a daemon and open its pages, in any order, so the dashboard is built before the
// first one; a checkout that already built it pays nothing. The release smoke has no dependencies
// installed and opens no page from source, so it skips this.
if (canBuildApp()) ensureAppBuilt()
afterAll(removeTempFolders)

// Loaded after test/preload.ts. It is a file of its own because afterAll()
// throws outside `bun test`, and tools/demo.ts imports test/preload.ts under
// plain bun.

import { afterAll } from 'bun:test'
import { removeTempFolders } from '../src/system/tests/fs/temp-folders.test-support'

afterAll(removeTempFolders)

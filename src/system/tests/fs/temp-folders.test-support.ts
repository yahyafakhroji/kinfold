// Folders a test helper makes for a whole test file, removed when that file is
// done. "exit" handlers do not run in `bun test`, so test/preload.ts removes
// them from an afterAll: after each file with --parallel, else at the end. With
// --rerun-each or --no-isolate tests can still follow it, so a helper that keeps
// a folder between tests must check that it is still there.

import { rmSync } from 'node:fs'

const folders = new Set<string>()

/** Marks a folder for removal after the test file, whether or not its tests clean up. Returns it. */
export function removeAfterTests(dir: string): string {
  folders.add(dir)
  return dir
}

export function removeTempFolders(): void {
  for (const dir of folders) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Windows refuses while something still has a file open. A folder left in the temp folder is no reason to fail the tests.
    }
  }
  folders.clear()
}

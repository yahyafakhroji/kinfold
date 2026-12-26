// The terminal recordings run tools/demo.ts under plain bun, not `bun test`.
// When it stops at start, vhs shows no error and waits forever, so a test
// starts it the way a tape does.

import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'kinfold-demo.'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

// The program plays a Mac and needs the macOS sqlite-vec build in .cache/vec0,
// which CI fetches on its macOS runner only.
test.skipIf(process.platform !== 'darwin')('the recording program starts outside bun test and ends on exit', async () => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'demo.ts')], {
    env: { PATH: process.env.PATH, HOME: root, KINFOLD_DEMO_ROOT: root, KINFOLD_DEMO_VERSION: '1.2.3' },
    stdin: new Blob(['exit\n']),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
  expect(stdout).toContain('$ ')
})

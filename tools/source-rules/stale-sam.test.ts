// The CLI was renamed from sam to kinfold. No source file may still tell a
// user to run a sam command or print a `sam: ` error prefix. It scans all of
// src/, so it lives in tools/ and runs on every pull request.

import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

test('no non-test source file still tells the user to run `sam <command>`', () => {
  const stale = /\bsam (install|uninstall|status|encrypt|decrypt|rekey|key|size|retention|scan|findings|purge|dashboard)\b/
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(join(dir, entry.name)) : entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [join(dir, entry.name)] : [])
  const stderrPrefix = /`sam: /
  const hits = walk(join(import.meta.dir, '..', '..', 'src')).filter((file) => stale.test(readFileSync(file, 'utf8')) || stderrPrefix.test(readFileSync(file, 'utf8')))
  expect(hits).toEqual([])
})

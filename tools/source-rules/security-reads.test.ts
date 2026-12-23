import { expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { posixOnly } from '../../test/platform-guards'

const SRC = join(import.meta.dir, '..', '..', 'src')
const KEYCHAIN_MODULE = 'resources/secrets/stores/keychain.ts'
const MARKERS = ['/usr/bin/security', 'find-generic-password', 'add-generic-password'] as const

/**
 * Text that names a marker without running `security`: the redaction rule
 * matches that command when an agent's transcript holds it, so it must name it.
 */
const ALLOWED: Readonly<Record<string, readonly (typeof MARKERS)[number][]>> = {
  'resources/redaction/rules.ts': ['find-generic-password'],
  // Compares an item's trusted program with this path, to tell an item written the old way.
  'resources/secrets/stores/security-framework.ts': ['/usr/bin/security'],
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : []
  })
}

posixOnly('POSIX paths')('only the Keychain module runs security', () => {
  const offenders = sourceFiles(SRC).flatMap((path) => {
    const name = relative(SRC, path)
    if (name === KEYCHAIN_MODULE) return []
    const text = readFileSync(path, 'utf8')
    const allowed = ALLOWED[name] ?? []
    return MARKERS.filter((marker) => text.includes(marker) && !allowed.includes(marker)).map((marker) => `${name}: ${marker}`)
  })
  expect(offenders).toEqual([])
})

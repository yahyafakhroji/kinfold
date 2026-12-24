import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SQLITE3MC_VERSION } from '../src/resources/sqlite/release'
import { VEC0_VERSION } from '../src/resources/vectors/vec0-release'
import { MODEL_REVISION } from '../src/resources/vectors/local-model'
import { BUNDLED_PACKAGES, NOTICES_PATH, VENDORED_VERSIONS, bundledClosure, renderNotices } from './third-party-notices'

const ROOT = join(import.meta.dir, '..')
const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }

test('THIRD_PARTY_NOTICES.md is current; run `bun tools/third-party-notices.ts` after a dependency change', () => {
  expect(readFileSync(NOTICES_PATH, 'utf8').replaceAll('\r\n', '\n')).toBe(renderNotices())
})

test('every runtime dependency is credited', () => {
  for (const name of Object.keys(manifest.dependencies)) expect(BUNDLED_PACKAGES).toContain(name)
})

test('every package the dashboard imports is credited', () => {
  const imports = new Set<string>()
  for (const file of new Bun.Glob('src/ui/dashboard/src/**/*.{ts,tsx,css}').scanSync(ROOT)) {
    // Bun.Glob answers with backslashes on Windows.
    if (file.includes('.test.') || file.replaceAll('\\', '/').includes('/tests/')) continue
    for (const [, specifier] of readFileSync(join(ROOT, file), 'utf8').matchAll(/(?:from |import\(|@import )['"]([^'"./][^'"]*)['"]/g)) {
      if (specifier!.startsWith('node:') || specifier!.startsWith('bun:') || specifier!.startsWith('@/')) continue
      const parts = specifier!.split('/')
      imports.add(specifier!.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]!)
    }
  }
  expect(imports.size).toBeGreaterThan(5)
  for (const name of imports) expect(BUNDLED_PACKAGES).toContain(name)
})

test('the closure reaches transitive dependencies and leaves type packages out', () => {
  const names = bundledClosure().map((entry) => entry.name)
  expect(names).toContain('@clack/core')
  expect(names.filter((name) => name.startsWith('@types/'))).toEqual([])
})

test('the vendored license texts were fetched at the versions the build pins', () => {
  expect(VENDORED_VERSIONS).toEqual({
    bun: readFileSync(join(ROOT, '.bun-version'), 'utf8').trim(),
    sqlite3mc: SQLITE3MC_VERSION,
    sqliteVec: VEC0_VERSION,
    onnxruntime: manifest.dependencies['onnxruntime-web']!,
    model: MODEL_REVISION,
  })
})

/** The notices' own section on rebuilding, up to the next heading of the same level. */
const relinkSection = (): string => renderNotices().split('## Rebuilding with changed LGPL libraries')[1]?.split('\n## ')[0] ?? ''

test('the notices offer the LGPL source in writing and say how to rebuild Kinfold with it', () => {
  const section = relinkSection()
  for (const needed of ['three years', 'github.com/yahyafakhroji/kinfold/issues', 'bun run build:release:local', 'tools/build-release.ts']) {
    expect(section).toContain(needed)
  }
})

test('the source named in the offer is the source of the Bun the programs are compiled with', () => {
  const section = relinkSection()
  // A Bun upgrade fails here until the copies are tagged and the text names the new versions.
  expect(section).toContain(`kinfold-bun-${VENDORED_VERSIONS.bun}`)
  expect(section).toContain((process.versions as Record<string, string>).webkit!)
})

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, dependenciesOf, misplacedTests, repoFiles, trackedFiles, upward } from './check-layers'

/** The import.meta.dir arguments that reach src/ from a test file's folder. */
const depth = (from: string): string => ['import.meta.dir', ...from.split('/').slice(1, -1).map(() => "'..'")].join(', ')

describe('check-layers', () => {
  test('a static import into a higher group is upward; one into the same or a lower group is not', () => {
    const deps = dependenciesOf('src/resources/a.ts', [
      "import { b } from '../controllers/b'",
      "import { c } from '../system/c'",
      "import { d } from './d'",
      "import { e } from 'node:fs'",
    ].join('\n'))
    expect(deps.map((dep) => dep.to)).toEqual(['src/controllers/b.ts', 'src/system/c.ts', 'src/resources/d.ts'])
    expect(upward(deps)).toEqual([{ from: 'src/resources/a.ts', to: 'src/controllers/b.ts', line: 1, kind: 'import' }])
  })

  test('dynamic import() and new URL(..., import.meta.url) count', () => {
    const deps = dependenciesOf('src/system/a.ts', [
      "const mod = await import('../resources/b')",
      "const worker = new URL('../plugins/no-such.ts', import.meta.url)",
    ].join('\n'))
    expect(deps).toEqual([
      { from: 'src/system/a.ts', to: 'src/resources/b.ts', line: 1, kind: 'dynamic-import' },
      { from: 'src/system/a.ts', to: 'src/plugins/no-such.ts', line: 2, kind: 'url' },
    ])
    expect(upward(deps)).toHaveLength(2)
  })

  test('type-only imports and re-exports count', () => {
    const deps = dependenciesOf('src/plugins/a.ts', [
      "import type { X } from '../controllers/b'",
      "export { Y } from '../ui/c'",
      'import {',
      '  Z,',
      "} from '../controllers/d'",
    ].join('\n'))
    expect(upward(deps).map((dep) => [dep.to, dep.line])).toEqual([
      ['src/controllers/b.ts', 1],
      ['src/ui/c.ts', 2],
      ['src/controllers/d.ts', 5],
    ])
  })

  test('a path that leaves src and comes back in is still resolved into its group', () => {
    const deps = dependenciesOf('src/resources/a.ts', "import { b } from '../../src/controllers/b'")
    expect(upward(deps).map((dep) => dep.to)).toEqual(['src/controllers/b.ts'])
  })

  test('a path built with join and backslashes is normalised', () => {
    const file = join('src', 'resources', 'a.ts').replaceAll('/', '\\')
    const deps = dependenciesOf(file, "import { b } from '../controllers/b'")
    expect(deps).toEqual([{ from: 'src/resources/a.ts', to: 'src/controllers/b.ts', line: 1, kind: 'import' }])
  })

  test('a string path under src counts in a test or test helper, file or folder, tracked or not', () => {
    const deps = dependenciesOf('src/resources/tests/a.test.ts', "const p = 'src/controllers/b.ts'")
    expect(upward(deps)).toEqual([{ from: 'src/resources/tests/a.test.ts', to: 'src/controllers/b.ts', line: 1, kind: 'path' }])
    expect(upward(dependenciesOf('src/resources/tests/test-support.ts', "const p = 'src/ui/dashboard'")).map((dep) => dep.to)).toEqual(['src/ui/dashboard'])
    expect(upward(dependenciesOf('src/resources/tests/a.test.ts', "const p = 'src/ui/dashboard/dist/index.html'")).map((dep) => dep.to)).toEqual(['src/ui/dashboard/dist/index.html'])
  })

  test('path segments that start at src and name a group count', () => {
    const deps = dependenciesOf('src/plugins/tests/a.test.ts', "const p = join(ROOT, 'src', 'controllers', 'cli')")
    expect(upward(deps)).toEqual([{ from: 'src/plugins/tests/a.test.ts', to: 'src/controllers/', line: 1, kind: 'path' }])
    expect(dependenciesOf('src/controllers/tests/a.test.ts', "mkdirSync(join(dir, 'build', 'src'))")).toEqual([])
  })

  test('a path from the test folder that climbs to src or into a higher group counts', () => {
    const toSrc = dependenciesOf('src/system/tests/platform/a.test.ts', "const SRC = join(import.meta.dir, '..', '..', '..')")
    expect(upward(toSrc)).toEqual([{ from: 'src/system/tests/platform/a.test.ts', to: 'src', line: 1, kind: 'path' }])
    const higher = dependenciesOf('src/resources/tests/a.test.ts', "const p = resolve(import.meta.dir, '../../controllers/cli')")
    expect(upward(higher).map((dep) => dep.to)).toEqual(['src/controllers/cli'])
    expect(upward(dependenciesOf('src/controllers/tests/a.test.ts', "const p = join(import.meta.dir, '../../../plugins/agents')"))).toEqual([])
    expect(upward(dependenciesOf('src/controllers/tests/a.test.ts', "const p = join(import.meta.dir, '../../../../test/fixtures')"))).toEqual([])
  })

  test('the whole-tree scans that moved to tools/source-rules would fail the check from src', () => {
    for (const [name, from] of [
      ['platform-reads', 'src/system/tests/platform/platform-reads.test.ts'],
      ['security-reads', 'src/resources/tests/secrets/security-reads.test.ts'],
      ['hook-imports', 'src/controllers/tests/cli/hook-imports.test.ts'],
      ['stale-sam', 'src/controllers/tests/cli/kinfold.test.ts'],
    ] as const) {
      const text = readFileSync(join(import.meta.dir, 'source-rules', `${name}.test.ts`), 'utf8').replace("import.meta.dir, '..', '..', 'src'", depth(from))
      expect(check([{ path: from, text }]).length, name).toBeGreaterThan(0)
    }
  })

  test('a string path in source code does not count', () => {
    expect(dependenciesOf('src/resources/a.ts', "const p = 'src/controllers/b.ts'")).toEqual([])
    expect(dependenciesOf('src/resources/tests/a.test.ts', 'const p = `src/controllers/${name}.ts`')).toEqual([])
  })

  test('every src test lives in a tests folder', () => {
    expect(misplacedTests(['src/controllers/tests/a.test.ts', 'src/ui/tests/x/p.dom.tsx', 'src/controllers/b.test.ts', 'src/c.test.ts'])).toEqual(['src/controllers/b.test.ts', 'src/c.test.ts'])
    expect(misplacedTests(['src/controllers/a.spec.ts', 'src/plugins/b_test.tsx', 'src/resources/c.test.mjs', 'src/ui/d.dom.tsx', 'src/system/e.ts'])).toEqual(['src/controllers/a.spec.ts', 'src/plugins/b_test.tsx', 'src/resources/c.test.mjs', 'src/ui/d.dom.tsx'])
    expect(misplacedTests([...trackedFiles()])).toEqual([])
  })

  test('the repo has no upward dependency', () => {
    expect(check(repoFiles())).toEqual([])
  })

  test('a new upward import fails the check', () => {
    const path = 'src/resources/observer/once.ts'
    const text = readFileSync(join(import.meta.dir, '..', path), 'utf8')
    expect(check([{ path, text }])).toEqual([])
    const found = check([{ path, text: `import '../../controllers/x'\n${text}` }])
    expect(found).toEqual([{ from: path, to: 'src/controllers/x.ts', line: 1, kind: 'import' }])
  })
})

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, dependenciesOf, repoFiles, upward } from './check-layers'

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

import { describe, expect, test } from 'bun:test'
import { fileStateSince, indexHistory, projectPath } from '../../code-state/history'

const LOG = [
  '@300', '', 'D\tsrc/new.ts', 'D\told/gone.ts',
  '@200', '', 'R090\tsrc/old.ts\tsrc/new.ts', 'R100\ta.ts\tb.ts',
  '@100', '', 'D\tback.ts',
]
const tree = new Set(['b.ts', 'back.ts', 'src/kept.ts'])
const history = indexHistory(LOG)
const at = (path: string, since: number): unknown => fileStateSince(path, since * 1000, history, tree)

describe('fileStateSince', () => {
  test('a file in the tree is present, also when it was deleted and came back', () => {
    expect(at('src/kept.ts', 0)).toEqual({ state: 'present' })
    expect(at('back.ts', 0)).toEqual({ state: 'present' })
  })

  test('a renamed file is moved, under its latest name', () => {
    expect(at('a.ts', 0)).toEqual({ state: 'moved', to: 'b.ts' })
  })

  test('a file renamed and then deleted is deleted', () => {
    expect(at('src/old.ts', 0)).toEqual({ state: 'deleted' })
  })

  test('only what happened after the memory counts', () => {
    expect(at('old/gone.ts', 250)).toEqual({ state: 'deleted' })
    expect(at('old/gone.ts', 350)).toEqual({ state: 'unknown' })
  })

  test('a file git never deleted is unknown, not deleted', () => {
    expect(at('dist/build.js', 0)).toEqual({ state: 'unknown' })
  })

  test('two files renamed back and forth do not loop', () => {
    const swap = indexHistory(['@2', 'R100\ty\tx', '@1', 'R100\tx\ty'])
    expect(fileStateSince('x', 0, swap, new Set())).toEqual({ state: 'unknown' })
  })
})

describe('projectPath', () => {
  const roots = ['/w/repo', '/w/repo-two']
  test.each([
    ['src/a.ts', 'src/a.ts'], ['./src/a.ts', 'src/a.ts'], ['src\\a.ts', 'src/a.ts'], ['src/a.ts:12', 'src/a.ts'], ['src/a.ts:12-40', 'src/a.ts'],
    ['/w/repo/src/a.ts', 'src/a.ts'], ['/w/repo-two/src/a.ts', 'src/a.ts'],
    ['/elsewhere/a.ts', null], ['../a.ts', null], ['~/a.ts', null], ['C:\\x\\a.ts', null], ['', null],
  ])('%s is %s', (path, expected) => {
    expect(projectPath(path, roots)).toBe(expected)
  })

  test('a Windows root is taken off a path with either slash', () => {
    expect(projectPath('C:\\w\\repo\\src\\a.ts', ['C:/w/repo'])).toBe('src/a.ts')
  })
})

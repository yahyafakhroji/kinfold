import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPause } from '../../../resources/context/pause-file'
import { USAGE, usageOf } from '../../install/args'
import { parsePauseArgs, runPauseCommand } from '../../cli/pause-cli'

const NOON = new Date(2027, 0, 5, 12, 0).getTime()
let root: string
let dataDir: string
let lines: string[]
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kinfold-pause-cli-'))
  dataDir = join(root, 'data')
  mkdirSync(dataDir)
  lines = []
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const run = (argv: string[], dir = dataDir): number => {
  const parsed = parsePauseArgs(argv)
  if (parsed === null || !parsed.ok) throw new Error(parsed === null ? 'not a pause command' : parsed.error)
  return runPauseCommand({ dataDir: dir, out: (line) => lines.push(line), now: () => NOON }, parsed.value)
}

test('pause takes a length in minutes, hours or days, and a wrong one says how to use it', () => {
  expect(parsePauseArgs(['status'])).toBeNull()
  expect(parsePauseArgs(['pause'])).toEqual({ ok: true, value: { command: 'pause', forMs: null } })
  expect(parsePauseArgs(['resume'])).toEqual({ ok: true, value: { command: 'resume' } })
  for (const [length, forMs] of [['30m', 1_800_000], ['2h', 7_200_000], ['1d', 86_400_000], ['30d', 2_592_000_000]] as const) {
    expect(parsePauseArgs(['pause', '--for', length])).toEqual({ ok: true, value: { command: 'pause', forMs } })
    expect(parsePauseArgs(['pause', `--for=${length}`])).toEqual({ ok: true, value: { command: 'pause', forMs } })
  }
  for (const argv of [['pause', '2h'], ['pause', '--for'], ['pause', '--for', '2'], ['pause', '--for', '0h'], ['pause', '--for', '31d'], ['pause', '--for', '2h', 'x'], ['resume', 'now']]) {
    expect({ argv, ok: parsePauseArgs(argv)?.ok }).toEqual({ argv, ok: false })
  }
  expect(USAGE).toContain('pause|resume')
  expect(usageOf('pause')).toContain('--for')
  expect(usageOf('resume')).not.toBeNull()
})

test('pause and resume work on the folder alone, with no daemon to ask, and say what happens', () => {
  expect(run(['pause', '--for', '2h'])).toBe(0)
  expect(readPause(dataDir, NOON)).toEqual({ until: NOON + 7_200_000 })
  expect(lines).toEqual(['paused until 14:00: agents on this computer save nothing and are given nothing', 'what you do meanwhile is never saved; to start again sooner: kinfold resume'])
  lines = []
  // A second pause replaces the first.
  expect(run(['pause'])).toBe(0)
  expect(readPause(dataDir, NOON)).toEqual({ until: null })
  expect(lines[0]).toStartWith('paused until you resume: ')
  lines = []
  expect(run(['resume'])).toBe(0)
  expect(run(['resume'])).toBe(0)
  expect(readPause(dataDir, NOON)).toBeNull()
  expect(lines).toEqual(['resumed: agents on this computer save and recall again', 'Kinfold is not paused'])
})

test('pausing a folder with no Kinfold in it is refused, not taken as done', () => {
  expect(run(['pause'], join(root, 'none'))).toBe(1)
  expect(lines.join()).toContain('kinfold install')
})

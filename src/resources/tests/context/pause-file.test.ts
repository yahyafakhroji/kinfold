// pause.json: the one thing a hook reads to know it must save and recall nothing.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_PAUSE_MS, PAUSE_FILE, clearPause, pauseEnd, readPause, writePause } from '../../context/pause-file'

const HOUR = 3_600_000
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kinfold-pause-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

test('no file means not paused, and so does a folder that is not there', () => {
  expect(readPause(dir)).toBeNull()
  expect(readPause(join(dir, 'none'))).toBeNull()
  // Nor does a folder that cannot be read at all: that is an error to report, not a wish to save nothing.
  expect(readPause(join(dir, '\u0000bad'))).toBeNull()
})

test('a pause lasts until it is cleared, and one with an end stops at that moment', () => {
  writePause(dir, null)
  expect(readPause(dir, Number.MAX_SAFE_INTEGER)).toEqual({ until: null })
  expect(clearPause(dir)).toBe(true)
  expect(readPause(dir)).toBeNull()
  expect(clearPause(dir)).toBe(false)

  writePause(dir, 5_000)
  expect(readPause(dir, 4_999)).toEqual({ until: 5_000 })
  expect(readPause(dir, 5_000)).toBeNull()
  // One that ran out was no longer a pause, so clearing it says so, and leaves no file behind.
  expect(clearPause(dir, 5_000)).toBe(false)
  expect(existsSync(join(dir, PAUSE_FILE))).toBe(false)
})

test('a file that cannot be understood still means paused: someone asked for nothing to be saved', () => {
  for (const content of ['', '{', '[]', 'null', '{"until":"soon"}', '{"until":-1}']) {
    writeFileSync(join(dir, PAUSE_FILE), content)
    expect({ content, pause: readPause(dir) }).toEqual({ content, pause: { until: null } })
  }
  rmSync(join(dir, PAUSE_FILE))
  mkdirSync(join(dir, PAUSE_FILE))
  expect(readPause(dir)).toEqual({ until: null })
})

test('it is written whole, readable by its owner only, and leaves no temporary file', () => {
  writePause(dir, null)
  expect(readdirSync(dir)).toEqual([PAUSE_FILE])
  if (process.platform !== 'win32') expect(statSync(join(dir, PAUSE_FILE)).mode & 0o777).toBe(0o600)
})

test('the end reads as a time today, a day and time later on, or "until you resume"', () => {
  const noon = new Date(2027, 0, 5, 12, 0).getTime()
  expect(pauseEnd({ until: null }, noon)).toBe('until you resume')
  expect(pauseEnd({ until: noon + 2 * HOUR + 5 * 60_000 }, noon)).toBe('until 14:05')
  expect(pauseEnd({ until: noon + 21 * HOUR }, noon)).toBe('until 6 Jan 09:00')
  expect(MAX_PAUSE_MS).toBe(30 * 24 * HOUR)
})

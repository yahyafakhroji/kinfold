// The dashboard's switch: the same file `kinfold pause` writes, so either one
// sees and ends what the other started.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readPause, writePause } from '../../../resources/context/pause-file'
import { type TempStore, openTempStore } from '../../../resources/tests/observer/test-support'
import { type RunningDaemon, startDaemon } from '../../daemon/daemon'

let temp: TempStore
let daemon: RunningDaemon | null
beforeEach(() => {
  temp = openTempStore('kinfold-pause-route-')
  daemon = null
})
afterEach(async () => {
  if (daemon !== null) await daemon.stop()
  temp.cleanup()
})

const start = (): RunningDaemon => (daemon = startDaemon({ dataDir: temp.dataDir, port: 0, fallbackDrainMs: 60_000, log: () => {} }))
const token = (): string => readFileSync(join(temp.dataDir, 'daemon.token'), 'utf8').trim()
const call = (method: string, body?: unknown): Promise<Response> =>
  fetch(`http://127.0.0.1:${daemon!.port}/data/pause`, {
    method,
    headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })

test('the dashboard reads, starts and ends the pause the hooks read', async () => {
  start()
  expect(await (await call('GET')).json()).toEqual({ paused: false, until: null })
  expect(await (await call('PUT', { paused: true })).json()).toEqual({ paused: true, until: null })
  expect(readPause(temp.dataDir)).toEqual({ until: null })

  const before = Date.now()
  const timed = (await (await call('PUT', { paused: true, minutes: 60 })).json()) as { paused: boolean; until: number }
  expect(timed.until).toBeGreaterThanOrEqual(before + 3_600_000)
  expect(readPause(temp.dataDir)).toEqual({ until: timed.until })

  expect(await (await call('PUT', { paused: false })).json()).toEqual({ paused: false, until: null })
  expect(readPause(temp.dataDir)).toBeNull()
  // One the terminal started shows here as well.
  writePause(temp.dataDir, null)
  expect(await (await call('GET')).json()).toEqual({ paused: true, until: null })
})

test('it refuses anything it does not understand, and changes nothing', async () => {
  start()
  for (const body of [{}, [], { paused: 'yes' }, { paused: true, minutes: 0 }, { paused: true, minutes: 1.5 }, { paused: true, minutes: 43_201 }, { paused: false, minutes: 5 }, { paused: true, for: '2h' }]) {
    expect({ body, status: (await call('PUT', body)).status }).toEqual({ body, status: 400 })
  }
  expect((await call('POST', { paused: true })).status).toBe(405)
  expect(readPause(temp.dataDir)).toBeNull()
})

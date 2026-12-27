// While Kinfold is paused the hook saves nothing and asks for nothing, for
// every agent and whether or not the daemon runs, and what was said meanwhile
// is not picked up after it resumes.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HOOK_SPECS, hookSpecFor } from '../../../plugins/agents/hook-specs'
import type { AgentId } from '../../../plugins/agents/profile'
import { writeDisplayFile } from '../../../resources/context/display-file'
import { clearPause, writePause } from '../../../resources/context/pause-file'
import { runHook } from '../../cli/hook'

const FIXTURES = join(import.meta.dir, '../../../../test/fixtures')
const HOSTS = (Object.keys(HOOK_SPECS) as AgentId[]).filter((host) => hookSpecFor(host) !== null)

let root: string
let dataDir: string
let requests: string[]
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kinfold-hook-pause-'))
  dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  requests = []
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const fakeDaemon = (): void => {
  writeFileSync(join(dataDir, 'daemon.json'), JSON.stringify({ pid: process.pid, port: 4 }))
  writeFileSync(join(dataDir, 'daemon.token'), 'a'.repeat(64))
}
const spooled = (): string[] => (existsSync(join(dataDir, 'spool')) ? readdirSync(join(dataDir, 'spool')).filter((name) => name.endsWith('.json')) : [])
const hook = (host: AgentId, input: string): Promise<string | null> =>
  runHook(input, dataDir, () => undefined, {}, {
    fetch: async (url: string) => {
      requests.push(url)
      return Response.json({ text: '<kinfold>pack</kinfold>', observationIds: [1], tokens: 1 })
    },
    fallback: false,
  }, host)

/** Every recorded payload of a host, as it reaches the hook's stdin. */
function payloads(host: AgentId): string[] {
  const dir = join(FIXTURES, host)
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => {
    const raw = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, unknown>
    return JSON.stringify(host === 'cursor' ? { ...raw, workspace_roots: [root] } : { ...raw, cwd: root })
  })
}

test('paused, no recorded payload of any agent is saved or gets memory, with the daemon up and down', async () => {
  let saved = 0
  let hosts = 0
  for (const host of HOSTS) {
    const inputs = payloads(host)
    clearPause(dataDir)
    const before = spooled().length
    for (const input of inputs) await hook(host, input)
    const captured = spooled().length - before
    if (captured > 0) hosts += 1
    saved += captured
  }
  // The same payloads do reach the spool when nothing is paused, or this test would prove nothing.
  expect(saved).toBeGreaterThan(30)
  expect(hosts).toBeGreaterThan(8)

  const before = spooled().length
  writePause(dataDir, null)
  for (const up of [false, true]) {
    if (up) fakeDaemon()
    requests = []
    for (const host of HOSTS) for (const input of payloads(host)) expect((await hook(host, input)) ?? '').not.toContain('<kinfold>')
    expect({ up, saved: spooled().length - before, requests }).toEqual({ up, saved: 0, requests: [] })
  }
})

const claude = (name: string): string => JSON.stringify({ ...JSON.parse(readFileSync(join(FIXTURES, 'claude-code', `${name}.json`), 'utf8')), cwd: root })

test('the agent says it is paused, to the user only, and nothing when the recall line is off', async () => {
  writePause(dataDir, null)
  const line = 'kinfold · paused until you resume; nothing is saved or recalled (kinfold resume)'
  expect(JSON.parse((await hook('claude-code', claude('user-prompt-submit')))!)).toEqual({ systemMessage: line })
  expect(JSON.parse((await hook('claude-code', claude('session-start')))!)).toEqual({ systemMessage: line })
  expect(await hook('claude-code', claude('stop'))).toBeNull()
  writeDisplayFile(dataDir, { showRecall: false })
  expect(await hook('claude-code', claude('user-prompt-submit'))).toBeNull()
})

test('it saves and recalls again after a resume or once the time is up, and never what came before', async () => {
  fakeDaemon()
  writePause(dataDir, null)
  await hook('claude-code', claude('user-prompt-submit'))
  clearPause(dataDir)
  expect(spooled()).toEqual([])
  expect(await hook('claude-code', claude('session-start'))).toContain('<kinfold>')
  expect(spooled()).toHaveLength(1)

  writePause(dataDir, Date.now() + 60_000)
  await hook('claude-code', claude('user-prompt-submit'))
  expect(spooled()).toHaveLength(1)
  writePause(dataDir, Date.now() - 1)
  await hook('claude-code', claude('user-prompt-submit'))
  expect(spooled()).toHaveLength(2)
})

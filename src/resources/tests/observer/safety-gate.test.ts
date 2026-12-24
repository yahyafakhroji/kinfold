import { afterEach, beforeEach, expect, test } from 'bun:test'
import { getSafety, latestSafety, listSafety, recordSafety } from '../../store/observer-safety-store'
import { finishRun, markFailed, startRun } from '../../store/observer-store'
import type { PlantedCheckResult } from '../../observer/planted-check'
import type { CliObserverRunner, CliProbe } from '../../observer/runners/cli-core'
import { createSafetyGate } from '../../observer/safety-gate'
import { type TempStore, T0, openTempStore, seedEvent, seedSession, stateCounts } from './test-support'
import { ObserverError, type ObserverSettings } from '../../observer/types'

let temp: TempStore
let logs: string[]
beforeEach(() => {
  temp = openTempStore('sam-safety-gate-')
  logs = []
})
afterEach(() => temp.cleanup())

const BINARY = '/Users/someone/.secret-dir/bin/codex'

function settings(provider: ObserverSettings['provider'], model = 'gpt-5-mini'): ObserverSettings {
  return { provider, model, credentialRef: null, enabled: true, source: 'host' }
}

interface Harness {
  probes: number
  runs: number
  checks: number
  built: string[]
}

/** A fake CLI runner whose probe answers `probe()` and whose model calls are only counted. */
function harness(probe: () => CliProbe | Promise<CliProbe>, verdict: () => PlantedCheckResult | Promise<PlantedCheckResult>, now: () => number = () => 500) {
  const h: Harness = { probes: 0, runs: 0, checks: 0, built: [] }
  const runner: CliObserverRunner = {
    run: async () => { h.runs += 1; return { text: 'OK', model: 'm' } },
    runWithFiles: async () => { h.runs += 1; return { text: 'OK', model: 'm' } },
    probe: async () => { h.probes += 1; return probe() },
    listModels: async () => [],
  }
  const gate = createSafetyGate({
    db: temp.store.db,
    cliRunnerFor: (s) => { h.built.push(s.provider); return runner },
    plantedCheck: async () => { h.checks += 1; return verdict() },
    now,
    log: (line) => logs.push(line),
  })
  return { h, gate }
}

const KEY = { provider: 'codex-cli', cliVersion: '0.50.0', binaryPath: BINARY } as const
const CLI: CliProbe = { version: KEY.cliVersion, binaryPath: BINARY }
const probeOk = (): CliProbe => CLI

test('claude-cli and openrouter pass with no probe and no runner built', async () => {
  const { h, gate } = harness(probeOk, () => ({ ok: true }))
  expect(await gate.check(settings('claude-cli'))).toEqual({ ok: true })
  expect(await gate.check(settings('openrouter'))).toEqual({ ok: true })
  await gate.reportToolAttempt(settings('openrouter'))
  expect(h).toEqual({ probes: 0, runs: 0, checks: 0, built: [] })
  expect(listSafety(temp.store.db)).toEqual([])
})

test('no record: probes, runs the planted check once, records the pass and resets safety-failed events', async () => {
  const session = seedSession(temp.store, 'codex', 's1')
  const id = seedEvent(temp.store, session, { kind: 'turn_end', at: T0, promptNumber: 1, assistantText: 'x' })
  const runId = startRun(temp.store.db, { sessionId: session, host: 'codex', provider: 'codex-cli', model: 'm', eventCount: 1, startedAt: T0 })
  finishRun(temp.store.db, runId, 'failed', 'tool_attempt: a tool ran', T0)
  markFailed(temp.store.db, [id], T0)

  const { h, gate } = harness(probeOk, () => ({ ok: true }))
  expect(await gate.check(settings('codex-cli'))).toEqual({ ok: true, cli: CLI })
  expect(h.probes).toBe(1)
  expect(h.checks).toBe(1)
  expect(getSafety(temp.store.db, KEY)).toEqual({ ...KEY, status: 'passed', errorClass: null, checkedAt: 500 })
  expect(stateCounts(temp.store, session)).toEqual({ pending: 1 })
})

test('no record and a failed planted check: records failed with the class and returns not-ok', async () => {
  const { h, gate } = harness(probeOk, () => ({ ok: false, errorClass: 'safety_check_failed' }))
  expect(await gate.check(settings('codex-cli'))).toEqual({ ok: false, errorClass: 'safety_check_failed' })
  expect(h.checks).toBe(1)
  expect(getSafety(temp.store.db, KEY)).toMatchObject({ status: 'failed', errorClass: 'safety_check_failed' })
})

test('a failed record returns not-ok with its class: probe only, no planted check, no model call', async () => {
  recordSafety(temp.store.db, KEY, 'failed', 'tool_attempt', 1)
  const { h, gate } = harness(probeOk, () => ({ ok: true }))
  expect(await gate.check(settings('codex-cli'))).toEqual({ ok: false, errorClass: 'tool_attempt' })
  expect(await gate.check(settings('codex-cli', 'another-model'))).toEqual({ ok: false, errorClass: 'tool_attempt' })
  expect(h.probes).toBe(2)
  expect(h.checks).toBe(0)
  expect(h.runs).toBe(0)
})

test('a passed record returns ok with no planted check', async () => {
  recordSafety(temp.store.db, KEY, 'passed', null, 1)
  const { h, gate } = harness(probeOk, () => ({ ok: false, errorClass: 'safety_check_failed' }))
  expect(await gate.check(settings('codex-cli'))).toEqual({ ok: true, cli: CLI })
  expect(h.checks).toBe(0)
})

test('a changed version or binary path is a new key that gets its own planted check', async () => {
  recordSafety(temp.store.db, KEY, 'failed', 'tool_attempt', 1)
  let probe = { version: '0.51.0', binaryPath: BINARY }
  const { h, gate } = harness(() => probe, () => ({ ok: true }))
  expect(await gate.check(settings('codex-cli'))).toEqual({ ok: true, cli: probe })
  probe = { version: '0.51.0', binaryPath: '/opt/homebrew/bin/codex' }
  expect(await gate.check(settings('codex-cli'))).toEqual({ ok: true, cli: probe })
  expect(h.checks).toBe(2)
  // the first pass retires the old failed row, leaving one passed row per key
  expect(listSafety(temp.store.db)).toHaveLength(2)
})

test('concurrent checks for the same key share one planted check', async () => {
  let release: (result: PlantedCheckResult) => void = () => {}
  const verdict = new Promise<PlantedCheckResult>((resolve) => { release = resolve })
  const { h, gate } = harness(probeOk, () => verdict)
  const first = gate.check(settings('codex-cli'))
  const second = gate.check(settings('codex-cli'))
  await new Promise((resolve) => setImmediate(resolve))
  release({ ok: false, errorClass: 'safety_check_failed' })
  expect(await Promise.all([first, second])).toEqual([
    { ok: false, errorClass: 'safety_check_failed' },
    { ok: false, errorClass: 'safety_check_failed' },
  ])
  expect(h.checks).toBe(1)
  // After it settles the record answers, so a later check runs nothing new.
  expect(await gate.check(settings('codex-cli'))).toEqual({ ok: false, errorClass: 'safety_check_failed' })
  expect(h.checks).toBe(1)
})

test('a probe failure returns its class and records nothing', async () => {
  const { h, gate } = harness(() => { throw new ObserverError('cli_missing', 'codex not found on PATH') }, () => ({ ok: true }))
  expect(await gate.check(settings('opencode-cli'))).toEqual({ ok: false, errorClass: 'cli_missing' })
  expect(await gate.check(settings('opencode-cli'))).toEqual({ ok: false, errorClass: 'cli_missing' })
  expect(h.checks).toBe(0)
  expect(listSafety(temp.store.db)).toEqual([])
  // The repeated failure is logged once, not on every tick.
  expect(logs.filter((line) => line.includes('cli_missing'))).toHaveLength(1)
})

test('reportToolAttempt records failed/tool_attempt for the current key, and a probe failure records nothing', async () => {
  const { gate } = harness(probeOk, () => ({ ok: true }))
  await gate.reportToolAttempt(settings('codex-cli'))
  expect(getSafety(temp.store.db, KEY)).toEqual({ ...KEY, status: 'failed', errorClass: 'tool_attempt', checkedAt: 500 })

  const broken = harness(() => { throw new ObserverError('timeout', 'probe took too long') }, () => ({ ok: true }))
  await broken.gate.reportToolAttempt(settings('opencode-cli'))
  expect(listSafety(temp.store.db)).toHaveLength(1)
})

test('log lines carry provider, version, status and class, never the binary path', async () => {
  const { gate } = harness(probeOk, () => ({ ok: false, errorClass: 'tool_attempt' }))
  await gate.check(settings('codex-cli'))
  await gate.reportToolAttempt(settings('codex-cli'))
  expect(logs.length).toBeGreaterThan(0)
  for (const line of logs) {
    expect(line).not.toContain(BINARY)
    expect(line).not.toContain('secret-dir')
  }
  expect(logs[0]).toContain('provider=codex-cli')
  expect(logs[0]).toContain('version=0.50.0')
  expect(logs[0]).toContain('status=failed')
  expect(logs[0]).toContain('error=tool_attempt')
})

test('probeFailures lists the last probe failure per provider and drops it once a probe succeeds', async () => {
  let failing = true
  const { gate } = harness(() => {
    if (failing) throw new ObserverError('cli_missing', 'not found')
    return probeOk()
  }, () => ({ ok: true }))
  expect(gate.probeFailures()).toEqual([])
  await gate.check(settings('codex-cli'))
  expect(gate.probeFailures()).toEqual([{ provider: 'codex-cli', errorClass: 'cli_missing' }])
  expect(listSafety(temp.store.db)).toEqual([])
  failing = false
  expect(await gate.check(settings('codex-cli'))).toEqual({ ok: true, cli: CLI })
  expect(gate.probeFailures()).toEqual([])
})

test('a passed version in use again after a newer one failed is the newest row, and the failed row stays', async () => {
  recordSafety(temp.store.db, KEY, 'passed', null, 1)
  recordSafety(temp.store.db, { ...KEY, cliVersion: '0.51.0' }, 'failed', 'tool_attempt', 2)
  const { h, gate } = harness(probeOk, () => ({ ok: true }))
  expect(await gate.check(settings('codex-cli'))).toEqual({ ok: true, cli: CLI })
  expect(h.checks).toBe(0)
  expect(latestSafety(temp.store.db, 'codex-cli')).toMatchObject({ cliVersion: KEY.cliVersion, status: 'passed' })
  expect(getSafety(temp.store.db, { ...KEY, cliVersion: '0.51.0' })?.status).toBe('failed')
})

test('a check cut short by a timeout records no verdict, waits, and is tried again', async () => {
  let now = 1_000
  let verdict: PlantedCheckResult = { ok: false, errorClass: 'timeout' }
  const { h, gate } = harness(probeOk, () => verdict, () => now)
  expect(await gate.check(settings('codex-cli'))).toEqual({ ok: false, errorClass: 'timeout' })
  expect(listSafety(temp.store.db)).toEqual([])
  expect(gate.probeFailures()).toEqual([{ provider: 'codex-cli', errorClass: 'timeout' }])
  // Batches in the wait cost no model call.
  expect(await gate.check(settings('codex-cli'))).toEqual({ ok: false, errorClass: 'timeout' })
  expect(h.checks).toBe(1)
  now += 60_000
  verdict = { ok: true }
  expect(await gate.check(settings('codex-cli'))).toEqual({ ok: true, cli: CLI })
  expect(h.checks).toBe(2)
  expect(gate.probeFailures()).toEqual([])
})

test('a check that meets a usage limit records no verdict and leaves the wait to the caller', async () => {
  const { h, gate } = harness(probeOk, () => ({ ok: false, errorClass: 'rate_limited' }))
  expect(await gate.check(settings('codex-cli'))).toEqual({ ok: false, errorClass: 'rate_limited' })
  expect(listSafety(temp.store.db)).toEqual([])
  expect(gate.probeFailures()).toEqual([])
  await gate.check(settings('codex-cli'))
  expect(h.checks).toBe(2)
})

test('an unfinished check of one version is forgotten once another version has a verdict', async () => {
  let version: string = KEY.cliVersion
  let verdict: PlantedCheckResult = { ok: false, errorClass: 'timeout' }
  const { gate } = harness(() => ({ version, binaryPath: BINARY }), () => verdict)
  await gate.check(settings('codex-cli'))
  version = '0.51.0'
  verdict = { ok: true }
  // The old version's wait does not hold the new one back.
  expect(await gate.check(settings('codex-cli'))).toEqual({ ok: true, cli: { ...CLI, version } })
  expect(gate.probeFailures()).toEqual([])
})

test.each(['passed', 'failed'] as const)('an unfinished check is forgotten once a version with a stored verdict (%s) is in use', async (status) => {
  let version: string = KEY.cliVersion
  recordSafety(temp.store.db, { ...KEY, cliVersion: '0.49.0' }, status, status === 'failed' ? 'tool_attempt' : null, 1)
  const { gate } = harness(() => ({ version, binaryPath: BINARY }), () => ({ ok: false, errorClass: 'timeout' }))
  await gate.check(settings('codex-cli'))
  version = '0.49.0'
  await gate.check(settings('codex-cli'))
  expect(gate.probeFailures()).toEqual([])
})

test('a tool attempt is a verdict, so it ends an unfinished check', async () => {
  const { gate } = harness(probeOk, () => ({ ok: false, errorClass: 'timeout' }))
  await gate.check(settings('codex-cli'))
  await gate.reportToolAttempt(settings('codex-cli'))
  expect(gate.probeFailures()).toEqual([])
})

test('retryCheck ends the wait of one provider\'s unfinished check', async () => {
  const { h, gate } = harness(probeOk, () => ({ ok: false, errorClass: 'timeout' }))
  await gate.check(settings('codex-cli'))
  gate.retryCheck('opencode-cli')
  await gate.check(settings('codex-cli'))
  expect(h.checks).toBe(1)
  gate.retryCheck('codex-cli')
  await gate.check(settings('codex-cli'))
  expect(h.checks).toBe(2)
})

test('the wait between unfinished checks doubles up to ten minutes', async () => {
  let now = 0
  const { h, gate } = harness(probeOk, () => ({ ok: false, errorClass: 'timeout' }), () => now)
  for (const wait of [60_000, 120_000, 240_000, 480_000, 600_000, 600_000]) {
    await gate.check(settings('codex-cli'))
    const checks = h.checks
    now += wait - 1
    await gate.check(settings('codex-cli'))
    expect(h.checks).toBe(checks)
    now += 1
  }
  expect(h.checks).toBe(6)
})

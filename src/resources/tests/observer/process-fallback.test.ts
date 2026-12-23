import { afterEach, beforeEach, expect, test } from 'bun:test'
import { providerBackoff } from '../../observer/backoff'
import { processSessionBatch } from '../../observer/process'
import type { PlantedCheckResult } from '../../observer/planted-check'
import type { CliObserverRunner } from '../../observer/runners/cli-core'
import { type GateResult, type SafetyGate, createSafetyGate } from '../../observer/safety-gate'
import { type ObserverErrorClass, ObserverError, type ObserverFallback, type ObserverPrompt, type ObserverRunner, type ObserverSettings } from '../../observer/types'
import { type ObserverSettingsInput, upsertObserverSettings } from '../../store/observer-settings-store'
import { RETRY_BASE_MS, finishRun, startRun } from '../../store/observer-store'
import { type TempStore, T0, fakeRunner, openTempStore, seedEvent, seedSession, stateCounts } from './test-support'

const MINUTE = 60_000
const LOCAL: ObserverFallback = { provider: 'openai-compatible', model: 'qwen2.5:7b', credentialRef: null, endpoint: 'http://127.0.0.1:11434/v1' }
const CODEX: ObserverFallback = { provider: 'codex-cli', model: 'gpt-5-mini', credentialRef: null }
const RATE_LIMITED = new ObserverError('rate_limited', 'claude exited 1: API Error: 429')

let temp: TempStore
let logs: string[]
let clock: number
let asked: string[]
/** What each provider answers; a provider missing here writes a usable summary. */
let replies: Record<string, string | Error>
beforeEach(() => {
  temp = openTempStore('kinfold-fallback-')
  logs = []
  clock = T0 + 120_000
  asked = []
  replies = {}
})
afterEach(() => temp.cleanup())

function save(change: Partial<ObserverSettingsInput> = {}, at: number = T0): void {
  upsertObserverSettings(temp.store.db, { host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, fallback: LOCAL, ...change }, at)
}

function seedTurn(sessionId: number, at: number = T0, promptNumber = 1): void {
  seedEvent(temp.store, sessionId, { kind: 'user_prompt', at, promptNumber, promptText: `run the tests ${promptNumber}` })
  seedEvent(temp.store, sessionId, { kind: 'turn_end', at: at + 30, promptNumber, assistantText: 'all green' })
}

function newSession(name = 's1'): number {
  const session = seedSession(temp.store, 'claude-code', name)
  seedTurn(session)
  return session
}

function summarise(prompt: ObserverPrompt): string {
  return JSON.stringify({
    observations: [{ type: 'discovery', title: 'Tests pass', narrative: '', facts: [], files: [], evidence: { strength: 'user-stated', sourceEventIds: [prompt.eventIds[0]] } }],
    summary: { request: 'run the tests', learned: 'they pass', completed: 'ran them', nextSteps: 'none' },
  })
}

function runnerFor(settings: ObserverSettings): ObserverRunner {
  asked.push(settings.provider)
  return fakeRunner([replies[settings.provider] ?? summarise], settings.model)
}

function batch(sessionId: number, safety?: SafetyGate, runners = runnerFor) {
  return processSessionBatch({ db: temp.store.db, runnerFor: runners, now: () => clock, log: (line) => logs.push(line), ...(safety === undefined ? {} : { safety }) }, sessionId)
}

function gateOf(check: (settings: ObserverSettings) => Promise<GateResult>): SafetyGate {
  return { check, reportToolAttempt: async () => {}, probeFailures: () => [], retryCheck: () => {} }
}

/** Failed runs already on record, the last one finishing now, so the provider's wait is `failures` doublings long. */
function failedBefore(provider: string, failures: number, errorClass = 'rate_limited'): void {
  const other = seedSession(temp.store, 'claude-code', 'earlier')
  for (let index = 0; index < failures; index += 1) {
    const id = startRun(temp.store.db, { sessionId: other, host: 'claude-code', provider, model: 'm', eventCount: 1, startedAt: clock })
    finishRun(temp.store.db, id, 'failed', `${errorClass}: seeded`, clock)
  }
}

/** A runner that answers only once released, so its batch stays in flight. */
function heldRunner(reply: string | Error | ((prompt: ObserverPrompt) => string)): { runner: ObserverRunner; release: () => void } {
  const gate = Promise.withResolvers<void>()
  const inner = fakeRunner([reply])
  return { runner: { run: async (prompt) => { await gate.promise; return inner.run(prompt) } }, release: gate.resolve }
}

const runs = () => temp.store.db.query('SELECT provider, model, fallback_for, status FROM observer_runs ORDER BY id').all() as Record<string, unknown>[]
const attempts = (sessionId: number) =>
  temp.store.db.query<{ n: number }, { sessionId: number }>('SELECT DISTINCT observer_attempts AS n FROM events WHERE session_id = $sessionId ORDER BY n').all({ sessionId }).map((row) => row.n)

test('a main model out of usage sends the next batch to the fallback, and the run and log say so', async () => {
  save()
  replies = { 'claude-cli': RATE_LIMITED }
  const session = newSession()
  expect(await batch(session)).toMatchObject({ status: 'failed', errorClass: 'rate_limited' })
  expect(await batch(session)).toMatchObject({ status: 'succeeded', events: 2 })

  expect(asked).toEqual(['claude-cli', 'openai-compatible'])
  expect(stateCounts(temp.store, session)).toEqual({ done: 2 })
  expect(runs()).toEqual([
    { provider: 'claude-cli', model: 'haiku', fallback_for: null, status: 'failed' },
    { provider: 'openai-compatible', model: 'qwen2.5:7b', fallback_for: 'claude-cli', status: 'succeeded' },
  ])
  expect(logs[0]).not.toContain('fallback=')
  expect(logs[1]).toContain('provider=openai-compatible model=qwen2.5:7b fallback=1 main=claude-cli main_error=rate_limited run=')
  expect(logs.join('\n')).not.toContain('11434')
})

test('once the main wait ends the main model is asked again: a success keeps it, another limit returns to the fallback', async () => {
  save()
  replies = { 'claude-cli': RATE_LIMITED }
  const session = newSession()
  await batch(session)
  clock += MINUTE
  expect(await batch(session)).toMatchObject({ status: 'failed', errorClass: 'rate_limited' })
  expect(await batch(session)).toMatchObject({ status: 'succeeded' })
  expect(asked).toEqual(['claude-cli', 'claude-cli', 'openai-compatible'])

  replies = {}
  clock += 2 * MINUTE
  for (const prompt of [2, 3]) {
    seedTurn(session, T0 + prompt * 1_000, prompt)
    expect(await batch(session)).toMatchObject({ status: 'succeeded' })
  }
  expect(asked.slice(3)).toEqual(['claude-cli', 'claude-cli'])
  expect(runs().slice(3).map((run) => run.fallback_for)).toEqual([null, null])
})

const OTHER_FAILURES: readonly ObserverErrorClass[] = ['auth_expired', 'credential_missing', 'timeout', 'exit_nonzero', 'http_error']
test.each([...OTHER_FAILURES])('a main model failing with %s never sends anything to the fallback', async (errorClass) => {
  save()
  replies = { 'claude-cli': new ObserverError(errorClass, 'broken') }
  const session = newSession()
  expect(await batch(session)).toMatchObject({ status: 'failed', errorClass })
  const other = newSession('s2')
  expect(await batch(other)).toMatchObject({ status: 'backoff', provider: 'claude-cli', errorClass })
  expect(asked).toEqual(['claude-cli'])
})

test('without a usable fallback the batch waits for the main model', async () => {
  replies = { 'claude-cli': RATE_LIMITED }
  const session = newSession()
  for (const fallback of [null, { ...LOCAL, endpoint: 'not a url' }, { ...LOCAL, provider: 'claude-cli' as const }]) {
    save({ fallback }, clock)
    clock += 1_000
    expect(await batch(session)).toMatchObject({ status: 'failed', errorClass: 'rate_limited' })
    expect(await batch(session)).toEqual({ status: 'backoff', provider: 'claude-cli', errorClass: 'rate_limited', failures: 1, retryAt: clock + MINUTE })
  }
  expect(new Set(asked)).toEqual(new Set(['claude-cli']))
})

test('with both out of usage nothing is asked and the events keep waiting', async () => {
  save()
  replies = { 'claude-cli': RATE_LIMITED, 'openai-compatible': RATE_LIMITED }
  const session = newSession()
  await batch(session)
  expect(await batch(session)).toMatchObject({ status: 'failed', errorClass: 'rate_limited' })
  for (let pass = 0; pass < 3; pass += 1) {
    expect(await batch(session)).toMatchObject({ status: 'backoff', provider: 'openai-compatible', errorClass: 'rate_limited' })
  }
  expect(asked).toEqual(['claude-cli', 'openai-compatible'])
  expect(stateCounts(temp.store, session)).toEqual({ pending: 2 })
  expect(attempts(session)).toEqual([0])
})

test('a fallback that only returns bad replies leaves the last try to the main model, and still gets newer events', async () => {
  save()
  replies = { 'claude-cli': RATE_LIMITED, 'openai-compatible': 'not json' }
  failedBefore('claude-cli', 3)
  const mainRetryAt = clock + 4 * MINUTE
  const session = newSession()
  expect(await batch(session)).toMatchObject({ status: 'failed', errorClass: 'bad_output' })
  clock += RETRY_BASE_MS
  expect(await batch(session)).toMatchObject({ status: 'failed', errorClass: 'bad_output' })
  clock += 2 * RETRY_BASE_MS
  expect(await batch(session)).toMatchObject({ status: 'backoff', provider: 'claude-cli' })
  expect(asked).toEqual(['openai-compatible', 'openai-compatible'])

  clock = mainRetryAt
  expect(await batch(session)).toMatchObject({ status: 'failed', errorClass: 'rate_limited' })
  expect(stateCounts(temp.store, session)).toEqual({ pending: 2 })
  expect(attempts(session)).toEqual([2])
  expect(await batch(session)).toMatchObject({ status: 'backoff', provider: 'claude-cli' })

  replies = { 'claude-cli': RATE_LIMITED }
  seedTurn(session, T0 + 1_000, 2)
  expect(await batch(session)).toMatchObject({ status: 'succeeded', events: 2 })
  expect(asked.at(-1)).toBe('openai-compatible')
  expect(stateCounts(temp.store, session)).toEqual({ done: 2, pending: 2 })

  replies = {}
  clock += 8 * MINUTE
  expect(await batch(session)).toMatchObject({ status: 'succeeded', events: 2 })
  expect(asked.at(-1)).toBe('claude-cli')
  expect(stateCounts(temp.store, session)).toEqual({ done: 4 })
})

test('a session end alone is not worth a fallback call while its turn waits for the main model', async () => {
  save()
  failedBefore('claude-cli', 3)
  const session = newSession()
  temp.store.db.run('UPDATE events SET observer_attempts = 2')
  seedEvent(temp.store, session, { kind: 'session_end', at: T0 + 1_000 })
  expect(await batch(session)).toMatchObject({ status: 'backoff', provider: 'claude-cli' })
  expect(asked).toEqual([])
  expect(stateCounts(temp.store, session)).toEqual({ pending: 3 })
})

test('a main wait that ends during the fallback safety check sends the batch to the main model', async () => {
  save({ fallback: CODEX })
  failedBefore('claude-cli', 1)
  const session = newSession()
  const held = Promise.withResolvers<GateResult>()
  const checked: string[] = []
  const running = batch(session, gateOf((settings) => {
    checked.push(settings.provider)
    return settings.provider === 'codex-cli' ? held.promise : Promise.resolve({ ok: true })
  }))
  await Bun.sleep(1)
  expect(checked).toEqual(['codex-cli'])
  clock += MINUTE
  held.resolve({ ok: true })
  expect(await running).toMatchObject({ status: 'succeeded' })
  expect(checked).toEqual(['codex-cli', 'claude-cli'])
  expect(asked).toEqual(['claude-cli'])
  expect(runs().at(-1)).toMatchObject({ provider: 'claude-cli', fallback_for: null })
})

test('a fallback that fails its safety check is blocked, with no run', async () => {
  save({ fallback: CODEX })
  failedBefore('claude-cli', 1)
  const session = newSession()
  expect(await batch(session, gateOf(async () => ({ ok: false, errorClass: 'safety_check_failed' })))).toEqual({ status: 'blocked', errorClass: 'safety_check_failed' })
  expect(asked).toEqual([])
  expect(runs()).toHaveLength(1)
  expect(stateCounts(temp.store, session)).toEqual({ pending: 2 })
})

test.each([
  ['replaced', "fallback_provider = 'openai-compatible', fallback_model = 'other', fallback_endpoint = 'http://127.0.0.1:9999/v1'", { status: 'succeeded' }, ['openai-compatible']],
  ['removed', 'fallback_provider = NULL', { status: 'backoff', provider: 'claude-cli' }, []],
  ['switched off with its agent', 'enabled = 0', { status: 'disabled' }, []],
])('a fallback %s during its safety check gets no session text', async (_name, change, outcome, providers) => {
  save({ fallback: CODEX })
  failedBefore('claude-cli', 3)
  const session = newSession()
  const safety = gateOf(async (settings) => {
    if (settings.provider === 'codex-cli') temp.store.db.run(`UPDATE observer_settings SET ${change} WHERE host = 'claude-code'`)
    return { ok: true }
  })
  expect(await batch(session, safety)).toMatchObject(outcome)
  expect(asked).toEqual(providers)
})

test('a fallback whose own wait starts during its safety check is not asked', async () => {
  save({ fallback: CODEX })
  failedBefore('claude-cli', 3)
  const session = newSession()
  const safety = gateOf(async () => {
    failedBefore('codex-cli', 1)
    return { ok: true }
  })
  expect(await batch(session, safety)).toMatchObject({ status: 'backoff', provider: 'codex-cli' })
  expect(asked).toEqual([])
})

test('of two batches ready when the main wait ends, one tries the main model and the other starts over on the fallback', async () => {
  save()
  failedBefore('claude-cli', 1)
  clock += MINUTE
  const first = newSession('s1')
  const second = newSession('s2')
  const main = heldRunner(RATE_LIMITED)
  const runners = (settings: ObserverSettings): ObserverRunner => {
    const usual = runnerFor(settings)
    return settings.provider === 'claude-cli' ? main.runner : usual
  }
  const probing = batch(first, undefined, runners)
  expect(await batch(second, undefined, runners)).toEqual({ status: 'idle' })
  expect(await batch(second, undefined, runners)).toMatchObject({ status: 'succeeded' })
  expect(asked).toEqual(['claude-cli', 'openai-compatible'])
  main.release()
  expect(await probing).toMatchObject({ status: 'failed', errorClass: 'rate_limited' })
  expect(providerBackoff(temp.store.db, 'claude-cli')).toMatchObject({ failures: 2 })
})

test('a healthy main model takes both of two batches in flight, with a fallback saved', async () => {
  save()
  const first = newSession('s1')
  const second = newSession('s2')
  const main = [heldRunner(summarise), heldRunner(summarise)]
  let next = 0
  const runners = (settings: ObserverSettings): ObserverRunner => {
    asked.push(settings.provider)
    return main[next++]!.runner
  }
  const running = [batch(first, undefined, runners), batch(second, undefined, runners)]
  await Bun.sleep(1)
  expect(asked).toEqual(['claude-cli', 'claude-cli'])
  for (const held of main) held.release()
  expect((await Promise.all(running)).map((outcome) => outcome.status)).toEqual(['succeeded', 'succeeded'])
})

test('while the main model is tried again after a timeout, another batch waits and the fallback is not asked', async () => {
  save()
  failedBefore('claude-cli', 1, 'timeout')
  clock += MINUTE
  const first = newSession('s1')
  const second = newSession('s2')
  const main = heldRunner(new ObserverError('timeout', 'slow'))
  const runners = (settings: ObserverSettings): ObserverRunner => {
    asked.push(settings.provider)
    return main.runner
  }
  const probing = batch(first, undefined, runners)
  expect(await batch(second, undefined, runners)).toMatchObject({ status: 'backoff', provider: 'claude-cli', errorClass: 'timeout' })
  main.release()
  expect(await probing).toMatchObject({ status: 'failed', errorClass: 'timeout' })
  expect(asked).toEqual(['claude-cli'])
})

test('once the fallback wait ends, one batch tries it while the others keep waiting', async () => {
  save()
  failedBefore('claude-cli', 5)
  failedBefore('openai-compatible', 1)
  clock += MINUTE
  const first = newSession('s1')
  const second = newSession('s2')
  const local = heldRunner(RATE_LIMITED)
  const runners = (settings: ObserverSettings): ObserverRunner => {
    asked.push(settings.provider)
    return local.runner
  }
  const probing = batch(first, undefined, runners)
  expect(await batch(second, undefined, runners)).toMatchObject({ status: 'backoff', provider: 'openai-compatible' })
  local.release()
  expect(await probing).toMatchObject({ status: 'failed', errorClass: 'rate_limited' })
  expect(asked).toEqual(['openai-compatible'])
})

test('one session processed twice at once is sent to the fallback only once', async () => {
  save()
  failedBefore('claude-cli', 3)
  const session = newSession()
  const outcomes = await Promise.all([batch(session), batch(session)])
  expect(outcomes.map((outcome) => outcome.status)).toEqual(['succeeded', 'idle'])
  expect(asked).toEqual(['openai-compatible'])
})

test('an agent switched off skips its events and asks neither model', async () => {
  save({ enabled: false })
  failedBefore('claude-cli', 3)
  const session = newSession()
  expect(await batch(session)).toEqual({ status: 'disabled' })
  expect(asked).toEqual([])
  expect(stateCounts(temp.store, session)).toEqual({ skipped: 2 })
})

/** The real gate for a CLI with no verdict yet, whose safety check answers `verdict()`. */
function checkingGate(verdict: () => PlantedCheckResult | Promise<PlantedCheckResult>): SafetyGate {
  const runner: CliObserverRunner = { ...fakeRunner([]), runWithFiles: async () => { throw new Error('unused') }, listModels: async () => [], probe: async () => ({ version: '2.0.0', binaryPath: '/bin/cli' }) }
  return createSafetyGate({ db: temp.store.db, cliRunnerFor: () => runner, plantedCheck: async () => verdict(), now: () => clock })
}
const LIMITED: PlantedCheckResult = { ok: false, errorClass: 'rate_limited' }
const CODEX_MAIN = { provider: 'codex-cli', model: 'gpt-5-mini', fallback: LOCAL } as const

test('a usage limit met by the main model\'s safety check starts its wait, and the same batch goes to the fallback', async () => {
  save(CODEX_MAIN)
  const session = newSession()
  expect(await batch(session, checkingGate(() => LIMITED))).toMatchObject({ status: 'succeeded', events: 2 })
  // The untested CLI got no session text.
  expect(asked).toEqual(['openai-compatible'])
  expect(runs()).toEqual([
    { provider: 'codex-cli', model: 'gpt-5-mini', fallback_for: null, status: 'failed' },
    { provider: 'openai-compatible', model: 'qwen2.5:7b', fallback_for: 'codex-cli', status: 'succeeded' },
  ])
  expect(attempts(session)).toEqual([0])
  expect(providerBackoff(temp.store.db, 'codex-cli')).toMatchObject({ errorClass: 'rate_limited', failures: 1 })
  expect(logs[0]).toContain('provider=codex-cli')
})

test('a main CLI updated while it is out of usage keeps its summaries on the fallback', async () => {
  save(CODEX_MAIN)
  failedBefore('codex-cli', 1)
  clock += MINUTE
  expect(await batch(newSession(), checkingGate(() => LIMITED))).toMatchObject({ status: 'succeeded' })
  expect(asked).toEqual(['openai-compatible'])
  expect(providerBackoff(temp.store.db, 'codex-cli')).toMatchObject({ failures: 2 })
})

test('batches that share one limited safety check add one failure between them', async () => {
  save(CODEX_MAIN)
  const held = Promise.withResolvers<PlantedCheckResult>()
  const safety = checkingGate(() => held.promise)
  const running = [batch(newSession('s1'), safety), batch(newSession('s2'), safety)]
  await Bun.sleep(1)
  held.resolve(LIMITED)
  expect((await Promise.all(running)).map((outcome) => outcome.status)).toEqual(['succeeded', 'succeeded'])
  expect(providerBackoff(temp.store.db, 'codex-cli')).toMatchObject({ failures: 1 })
})

test('with no fallback, or with the fallback\'s own check limited too, the events wait with no attempt counted', async () => {
  save({ ...CODEX_MAIN, fallback: null })
  const alone = newSession('s1')
  expect(await batch(alone, checkingGate(() => LIMITED))).toMatchObject({ status: 'backoff', provider: 'codex-cli', errorClass: 'rate_limited' })
  expect(stateCounts(temp.store, alone)).toEqual({ pending: 2 })

  save({ fallback: CODEX }, clock)
  clock += 1
  failedBefore('claude-cli', 3)
  const both = newSession('s2')
  expect(await batch(both, checkingGate(() => LIMITED))).toMatchObject({ status: 'backoff', provider: 'codex-cli' })
  expect(runs().at(-1)).toMatchObject({ provider: 'codex-cli', fallback_for: 'claude-cli', status: 'failed' })
  expect(stateCounts(temp.store, both)).toEqual({ pending: 2 })
  expect(attempts(both)).toEqual([0])
  expect(asked).toEqual([])
})

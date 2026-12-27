import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { seedObservation } from '../../../resources/tests/context/test-support'
import { type TraceBuffer, createTraceBuffer } from '../../../system/debug/trace'
import { type TempStore, T0, fakeRunner, openTempStore, seedEvent } from '../../../resources/tests/observer/test-support'
import { sessionDeliveries } from '../../../resources/store/context-store'
import { MAX_OBSERVER_ATTEMPTS } from '../../../resources/store/observer-store'
import { upsertProject, upsertSession } from '../../../resources/store/writes'
import { DAEMON_ONLY_TIMEOUT_MS } from '../../../resources/context/daemon'
import { PROMPT_SERVE_BUDGET_MS, contextHandler, shownBudgetMs, withOwnNotice } from '../../daemon/context-route'
import { readUpdateState, writeUpdateState } from '../../update/state'
import { type RunningDaemon, startDaemon } from '../../daemon/daemon'

let temp: TempStore
let daemon: RunningDaemon | null
let logs: string[]
let projectKey: string
let session: number

beforeEach(() => {
  temp = openTempStore('sam-context-route-')
  daemon = null
  logs = []
  // The temp root is not a git checkout, so the daemon's resolver keys it by path.
  projectKey = temp.root
  upsertProject(temp.store.db, { key: projectKey, kind: 'path', displayName: 'route-repo' }, T0)
  session = upsertSession(temp.store.db, { host: 'claude-code', hostSessionId: 'cc-1', projectKey, cwd: projectKey, occurredAt: T0 })
})
afterEach(async () => {
  if (daemon !== null) await daemon.stop()
  temp.cleanup()
})

function start(observer?: Parameters<typeof startDaemon>[0]['observer']): RunningDaemon {
  daemon = startDaemon({ dataDir: temp.dataDir, port: 0, fallbackDrainMs: 60_000, log: (line) => logs.push(line), ...(observer !== undefined ? { observer } : {}) })
  return daemon
}

const token = (): string => readFileSync(join(temp.dataDir, 'daemon.token'), 'utf8').trim()
const url = (path: string): string => `http://127.0.0.1:${daemon!.port}${path}`
const post = (path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(url(path), { method: 'POST', headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
const contextBody = (hostSessionId = 'cc-1') => ({ host: 'claude-code', cwd: projectKey, hostSessionId, channel: 'session_start' })
const rows = (sql: string) => temp.store.db.query(sql).all() as Record<string, unknown>[]

test('POST /context resolves the project from cwd, returns the pack and records the injection', async () => {
  const id = seedObservation(temp.store, { sessionId: session, projectKey, host: 'opencode', title: 'Route serves stored packs', at: T0 })
  start()
  const response = await post('/context', contextBody())
  expect(response.status).toBe(200)
  const body = (await response.json()) as { text: string; observationIds: number[]; tokens: number }
  expect(body.text).toContain(`Route serves stored packs (#${id})`)
  expect(body.observationIds).toEqual([id])
  expect(body.tokens).toBeGreaterThan(0)
  expect(rows('SELECT session_id, host, host_session_id, channel, tokens FROM injections')).toEqual([
    { session_id: session, host: 'claude-code', host_session_id: 'cc-1', channel: 'session_start', tokens: body.tokens },
  ])
  expect(logs.some((line) => line.startsWith('context host=claude-code channel=session_start'))).toBe(true)
  expect(logs.join('\n')).not.toContain('Route serves stored packs')
  expect(logs.join('\n')).not.toContain(projectKey)
})

test('POST /context needs the token and a loopback Host, like every other route', async () => {
  start()
  const anonymous = await fetch(url('/context'), { method: 'POST', body: JSON.stringify(contextBody()) })
  expect(anonymous.status).toBe(401)
  expect((await post('/context', contextBody(), { authorization: `Bearer ${'0'.repeat(64)}` })).status).toBe(401)
  expect((await post('/context', contextBody(), { host: `evil.example:${daemon!.port}` })).status).toBe(403)
  expect((await post('/observer/retry', { all: true }, { host: 'evil.example' })).status).toBe(403)
  expect((await fetch(url('/observer/retry'), { method: 'POST', body: '{"all":true}' })).status).toBe(401)
})

test('bad bodies are 400 without echoing them, and GET is 405', async () => {
  start()
  for (const body of [{}, { ...contextBody(), cwd: 'relative/path' }, { ...contextBody(), channel: 'mcp' }, { ...contextBody(), hostSessionId: '' }]) {
    expect((await post('/context', body)).status).toBe(400)
  }
  const raw = await fetch(url('/context'), { method: 'POST', headers: { authorization: `Bearer ${token()}` }, body: 'SECRET-NOT-JSON' })
  expect(raw.status).toBe(400)
  expect(await raw.text()).not.toContain('SECRET')
  expect((await fetch(url('/context'), { headers: { authorization: `Bearer ${token()}` } })).status).toBe(405)
  expect((await post('/observer/retry', {})).status).toBe(400)
})

test('a warm pack serves 50 calls well inside 1.5 s', async () => {
  for (let index = 0; index < 40; index += 1) {
    seedObservation(temp.store, { sessionId: session, projectKey, host: index % 2 === 0 ? 'claude-code' : 'opencode', title: `Fact ${index} about part p${index * 17}`, at: T0 + index })
  }
  start()
  expect((await post('/context', contextBody())).status).toBe(200)
  const startedAt = performance.now()
  const timings: number[] = []
  for (let call = 0; call < 50; call += 1) {
    const before = performance.now()
    expect((await post('/context', contextBody(`cc-${call}`))).status).toBe(200)
    timings.push(performance.now() - before)
  }
  expect(performance.now() - startedAt).toBeLessThan(1_500)
  timings.sort((a, b) => a - b)
  expect(timings[Math.floor(timings.length * 0.95)]!).toBeLessThan(30)
  expect(rows('SELECT count(*) AS n FROM injections')).toEqual([{ n: 51 }])
})

test('POST /observer/retry resets failed events for one session or for all', async () => {
  const other = upsertSession(temp.store.db, { host: 'opencode', hostSessionId: 'oc-1', projectKey, cwd: projectKey, occurredAt: T0 })
  const ids = [seedEvent(temp.store, session, { kind: 'turn_end', at: T0 }), seedEvent(temp.store, other, { kind: 'turn_end', at: T0 })]
  temp.store.db.run(`UPDATE events SET observer_state = 'failed', observer_attempts = ${MAX_OBSERVER_ATTEMPTS}, observer_retry_at = 1`)
  start()

  expect(await (await post('/observer/retry', { sessionId: session })).json()).toEqual({ reset: 1 })
  expect(rows(`SELECT observer_state, observer_attempts, observer_retry_at FROM events WHERE event_id = '${ids[0]}'`)).toEqual([
    { observer_state: 'pending', observer_attempts: 0, observer_retry_at: null },
  ])
  expect(await (await post('/observer/retry', { all: true })).json()).toEqual({ reset: 1 })
  expect(rows("SELECT count(*) AS n FROM events WHERE observer_state = 'failed'")).toEqual([{ n: 0 }])
  expect(logs).toContain(`observer retry scope=session=${session} events=1`)
  expect(logs).toContain('observer retry scope=all events=1')
})

test('the observer writing to a project rebuilds its packs', async () => {
  seedEvent(temp.store, session, { kind: 'tool_result', at: T0, promptNumber: 1, tool: { name: 'Bash', output: '12 pass', exitCode: 0 } })
  seedEvent(temp.store, session, { kind: 'turn_end', at: T0 + 10, promptNumber: 1, assistantText: 'done' })
  const runner = fakeRunner([(prompt) => JSON.stringify({
    observations: [{ type: 'discovery', title: 'Freshly observed fact', narrative: '', facts: [], files: [], evidence: { strength: 'tool-verified', sourceEventIds: [prompt.eventIds[0]] } }],
    summary: { request: 'r', learned: 'l', completed: 'c', nextSteps: 'Ship task 8' },
  })])
  start({ runnerFor: () => runner, tickMs: 60_000, resetCheckMs: 60_000 })
  await daemon!.observer!.whenIdle()

  const packs = rows('SELECT host_profile, body FROM context_packs ORDER BY host_profile') as { host_profile: string; body: string }[]
  expect(packs.map((pack) => pack.host_profile)).toEqual(['claude-code', 'default', 'opencode'])
  for (const pack of packs) {
    expect(pack.body).toContain('Freshly observed fact')
    expect(pack.body).toContain('Unverified next steps, written by the observer model after the latest session: Ship task 8')
  }
  expect(logs.some((line) => line.startsWith(`context packs rebuilt session=${session} packs=3`))).toBe(true)
})

test('a prompt with text gets related memory and a log line with counts and outcome, never the prompt', async () => {
  const other = upsertSession(temp.store.db, { host: 'opencode', hostSessionId: 'oc-old', projectKey, cwd: projectKey, occurredAt: T0 - 10_000 })
  seedObservation(temp.store, { sessionId: other, projectKey, host: 'opencode', title: 'CSV parser drops quotes on export', at: T0 - 5_000 })
  start()
  const response = await post('/context', { host: 'claude-code', cwd: projectKey, hostSessionId: 'cc-1', channel: 'prompt', prompt: 'csv parser PROMPT-WORDS' })
  expect(response.status).toBe(200)
  const line = logs.find((entry) => entry.startsWith('context host=claude-code channel=prompt'))!
  expect(line).toMatch(/ related=\d+ semantic=off /)
  expect(logs.join('\n')).not.toContain('PROMPT-WORDS')
})

function slowHandler(late: number): ReturnType<typeof contextHandler> {
  const ticks = [0, late]
  return contextHandler({
    db: temp.store.db, projectKeyFor: () => ({ key: projectKey, kind: 'path', displayName: 'route-repo' }), log: (line) => logs.push(line),
    gate: () => true, now: () => T0, clock: () => ticks.shift() ?? late,
  })
}

function seedOtherSessionMemory(): number {
  const other = upsertSession(temp.store.db, { host: 'opencode', hostSessionId: 'oc-old', projectKey, cwd: projectKey, occurredAt: T0 - 10_000 })
  return seedObservation(temp.store, { sessionId: other, projectKey, host: 'opencode', title: 'CSV parser drops quotes on export', at: T0 - 5_000 })
}

test('a prompt answer that came after the hook stopped waiting is recorded as late, and the next prompt carries it again', async () => {
  seedOtherSessionMemory()
  const handler = slowHandler(PROMPT_SERVE_BUDGET_MS + 1)
  const answer = await handler({ host: 'claude-code', cwd: projectKey, hostSessionId: 'cc-1', channel: 'prompt', prompt: 'csv parser quotes' })
  expect(answer.observationIds.length).toBeGreaterThan(0)
  expect(rows("SELECT observation_ids AS ids, late FROM injections WHERE channel = 'prompt'")).toEqual([{ ids: JSON.stringify(answer.observationIds), late: 1 }])
  expect(logs.some((line) => line.includes(' late=1 '))).toBe(true)
  // Not counted as sent: the same memory is offered again.
  expect(sessionDeliveries(temp.store.db, 'claude-code', 'cc-1').sentIds).toEqual([])
  expect(rows('SELECT count(*) AS n FROM related_served')).toEqual([{ n: 0 }])
})

test('time a request waited before the daemon could start on it counts towards late, and the next prompt carries the memory again', async () => {
  const id = seedOtherSessionMemory()
  // The daemon's thread was held 160 ms, then the answer took 30 ms: the hook, which waits 200 ms, had most likely left.
  const ask = (sentAt: number) => slowHandler(30)({ host: 'claude-code', cwd: projectKey, hostSessionId: 'cc-1', channel: 'prompt', prompt: 'csv parser quotes', sentAt })
  expect((await ask(T0 - 190)).observationIds).toEqual([id])
  expect(rows("SELECT late, duration_ms AS ms FROM injections WHERE channel = 'prompt'")).toEqual([{ late: 1, ms: 30 }])
  expect(sessionDeliveries(temp.store.db, 'claude-code', 'cc-1').sentIds).toEqual([])
  expect(rows('SELECT count(*) AS n FROM related_served')).toEqual([{ n: 0 }])

  // Asked again with no wait before it, the same memory is offered and now counts as sent.
  expect((await ask(T0 - 40)).observationIds).toEqual([id])
  expect(sessionDeliveries(temp.store.db, 'claude-code', 'cc-1').sentIds).toEqual([id])
})

test('a send time after the daemon\'s own clock never makes an answer look faster than it was', async () => {
  seedOtherSessionMemory()
  await slowHandler(PROMPT_SERVE_BUDGET_MS + 1)({ host: 'claude-code', cwd: projectKey, hostSessionId: 'cc-1', channel: 'prompt', prompt: 'csv parser quotes', sentAt: T0 + 60_000 })
  expect(rows("SELECT late FROM injections WHERE channel = 'prompt'")).toEqual([{ late: 1 }])
})

test('a hub ignores the send time: it comes from the device\'s clock, and the hub was told how long the device waits', async () => {
  seedOtherSessionMemory()
  await slowHandler(30)({ host: 'claude-code', cwd: projectKey, hostSessionId: 'cc-1', channel: 'prompt', prompt: 'csv parser quotes', sentAt: T0 - 60_000 }, { projectKey, budgetMs: 100 })
  expect(rows("SELECT late FROM injections WHERE channel = 'prompt'")).toEqual([{ late: 0 }])
})

test('OpenCode waits longer than the hooks: an answer inside its wait is an ordinary row', async () => {
  seedOtherSessionMemory()
  const handler = slowHandler(PROMPT_SERVE_BUDGET_MS + 1)
  const answer = await handler({ host: 'opencode', cwd: projectKey, hostSessionId: 'oc-1', channel: 'prompt', prompt: 'csv parser quotes' })
  expect(answer.observationIds.length).toBeGreaterThan(0)
  expect(rows("SELECT late FROM injections WHERE channel = 'prompt'")).toEqual([{ late: 0 }])
  expect(sessionDeliveries(temp.store.db, 'opencode', 'oc-1').sentIds).toEqual(answer.observationIds)
})

describe('update notices', () => {
  const NOTICE_HOME = (): string => temp.dataDir
  const seedState = (notified: Record<string, string> = {}): void => writeUpdateState(NOTICE_HOME(), { lastAttemptAt: 1, latestVersion: '0.2.0', checkedAt: 1, notified })
  const handler = (ticks: number[] = [], envVars: () => Record<string, string> = () => ({})) => contextHandler({
    db: temp.store.db, projectKeyFor: () => ({ key: projectKey, kind: 'path', displayName: 'route-repo' }) as never, log: () => undefined, now: () => T0,
    clock: () => ticks.shift() ?? 0, updates: { dataDir: NOTICE_HOME(), version: '0.1.0', envVars },
  })
  const ask = (h: ReturnType<typeof handler>, channel: 'session_start' | 'request' | 'prompt', host = 'claude-code') =>
    h({ host, cwd: projectKey, hostSessionId: 'cc-1', channel, ...(channel === 'prompt' ? { prompt: 'hello there' } : {}) })

  test('session start and the first request carry the notice, prompt deltas never', async () => {
    seedState()
    const h = handler()
    expect((await ask(h, 'prompt')).updateNotice).toBeUndefined()
    expect((await ask(h, 'session_start')).updateNotice).toEqual({ version: '0.2.0', channel: 'curl' })
    expect((await ask(h, 'session_start')).updateNotice).toBeUndefined()
    expect((await ask(h, 'request', 'opencode')).updateNotice?.version).toBe('0.2.0')
  })

  test('a slow answer does not mark the notice shown', async () => {
    seedState()
    const h = handler([0, 0, PROMPT_SERVE_BUDGET_MS + 50])
    const slow = await ask(h, 'session_start')
    expect(slow.updateNotice?.version).toBe('0.2.0')
    expect(readUpdateState(NOTICE_HOME()).notified).toEqual({})
    expect((await ask(h, 'session_start')).updateNotice?.version).toBe('0.2.0')
    expect(readUpdateState(NOTICE_HOME()).notified).toEqual({ 'claude-code': '0.2.0' })
  })

  test('a notice whose request waited past the hook\'s wait is not marked shown either', async () => {
    seedState()
    const answer = await handler()({ host: 'claude-code', cwd: projectKey, hostSessionId: 'cc-1', channel: 'session_start', sentAt: T0 - PROMPT_SERVE_BUDGET_MS - 1 })
    expect(answer.updateNotice?.version).toBe('0.2.0')
    expect(readUpdateState(NOTICE_HOME()).notified).toEqual({})
  })

  test('on a device, a notice whose request waited past the hook\'s wait is not marked shown either', async () => {
    seedState()
    const updates = { dataDir: NOTICE_HOME(), version: '0.1.0', envVars: () => ({}) }
    const ask = withOwnNotice(updates, async () => ({ text: '', observationIds: [], tokens: 0 }), () => T0)
    const start = { host: 'claude-code', cwd: projectKey, hostSessionId: 'cc-1', channel: 'session_start' } as const
    expect((await ask({ ...start, sentAt: T0 - PROMPT_SERVE_BUDGET_MS - 1 })).updateNotice?.version).toBe('0.2.0')
    expect(readUpdateState(NOTICE_HOME()).notified).toEqual({})
    expect((await ask({ ...start, sentAt: T0 - 1 })).updateNotice?.version).toBe('0.2.0')
    expect(readUpdateState(NOTICE_HOME()).notified).toEqual({ 'claude-code': '0.2.0' })
  })

  test('a 500 ms answer is shown to OpenCode, which waits that long, but not to Claude Code', async () => {
    seedState()
    const h = handler([0, 0, 500, 0, 0, 500])
    expect((await ask(h, 'session_start', 'claude-code')).updateNotice?.version).toBe('0.2.0')
    expect(readUpdateState(NOTICE_HOME()).notified).toEqual({})
    expect((await ask(h, 'request', 'opencode')).updateNotice?.version).toBe('0.2.0')
    expect(readUpdateState(NOTICE_HOME()).notified).toEqual({ opencode: '0.2.0' })
    expect(shownBudgetMs('opencode')).toBe(DAEMON_ONLY_TIMEOUT_MS)
    expect(shownBudgetMs('codex')).toBe(PROMPT_SERVE_BUDGET_MS)
  })

  test('KINFOLD_NO_UPDATE_CHECK=1 gives no session-start notice and no banner', async () => {
    seedState()
    const h = handler([], () => ({ KINFOLD_NO_UPDATE_CHECK: '1' }))
    expect((await ask(h, 'session_start')).updateNotice).toBeUndefined()
    expect(readUpdateState(NOTICE_HOME()).notified).toEqual({})
    daemon = startDaemon({ dataDir: temp.dataDir, port: 0, version: '0.1.0', fallbackDrainMs: 60_000, log: () => undefined, updateCheck: { fetch: () => new Promise<Response>(() => undefined), envVars: () => ({ KINFOLD_NO_UPDATE_CHECK: '1' }) } })
    const banner = await fetch(url('/update'), { headers: { authorization: `Bearer ${token()}` } })
    expect(await banner.json()).toMatchObject({ notice: null })
  })

  test('GET /update answers the banner and never marks anything shown', async () => {
    writeUpdateState(NOTICE_HOME(), { lastAttemptAt: 1, latestVersion: '0.2.0', checkedAt: 1, notified: {} })
    daemon = startDaemon({ dataDir: temp.dataDir, port: 0, version: '0.1.0', fallbackDrainMs: 60_000, log: () => undefined, updateCheck: { fetch: () => new Promise<Response>(() => undefined), envVars: () => ({}) } })
    const response = await fetch(url('/update'), { headers: { authorization: `Bearer ${token()}` } })
    expect(await response.json()).toMatchObject({ notice: { version: '0.2.0', message: 'Kinfold 0.2.0 is available. Run `kinfold update`.' } })
    expect(readUpdateState(NOTICE_HOME()).notified).toEqual({})
    expect((await fetch(url('/update'))).status).toBe(401)
    const viaContext = (await (await post('/context', contextBody())).json()) as { updateNotice?: unknown }
    expect(viaContext.updateNotice).toEqual({ version: '0.2.0', channel: 'curl' })
  })
})

describe('the debug trace', () => {
  const handler = (trace?: TraceBuffer, extra: Partial<Parameters<typeof contextHandler>[0]> = {}) => contextHandler({
    db: temp.store.db, projectKeyFor: () => ({ key: projectKey, kind: 'path' }) as never, log: (line) => logs.push(line), now: () => T0 + 1_000,
    ...(trace !== undefined ? { trace } : {}), ...extra,
  })
  const events = (trace: TraceBuffer) => trace.read({ after: 0, host: null, project: null }).events
  /** A trace with a debug watcher connected, as the daemon has while `kinfold watch --debug` polls. */
  const watched = (): TraceBuffer => {
    const trace = createTraceBuffer()
    trace.read({ after: null, host: null, project: null })
    return trace
  }
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5))
  const startBody = (hostSessionId = 'cc-1') => ({ ...contextBody(hostSessionId), channel: 'session_start' as const })
  const prompt = (text: string) => ({ host: 'claude-code', cwd: projectKey, hostSessionId: 'cc-1', channel: 'prompt' as const, prompt: text })

  test('a session start is traced with its pack rows and tokens, after the answer is returned', async () => {
    const id = seedObservation(temp.store, { sessionId: session, projectKey, host: 'opencode', title: 'Route serves stored packs', at: T0 })
    const trace = watched()
    const answer = await handler(trace)(startBody())
    // The answer does not wait for the trace.
    expect(events(trace)).toEqual([])
    await tick()
    expect(events(trace)).toMatchObject([{ kind: 'start', host: 'claude-code', project: 'route-repo', projectKey, hostSessionId: 'cc-1', rows: [{ id, title: 'Route serves stored packs' }], tokens: answer.tokens }])
  })

  test('a prompt is traced with the hook timing, the new memory, the search and what was sent', async () => {
    const other = upsertSession(temp.store.db, { host: 'opencode', hostSessionId: 'oc-1', projectKey, cwd: projectKey, occurredAt: T0 - 10_000 })
    const old = seedObservation(temp.store, { sessionId: other, projectKey, host: 'opencode', title: 'CSV parser drops quotes', at: T0 - 5_000 })
    const trace = watched()
    const answer = await handler(trace)(prompt('why does the csv parser drop quotes?'))
    await tick()
    const [event] = events(trace)
    expect(event).toMatchObject({ kind: 'prompt', hook: { late: false, heldOut: false, budgetMs: PROMPT_SERVE_BUDGET_MS }, sent: { ids: answer.observationIds, tokens: answer.tokens } })
    expect(event!.kind === 'prompt' && event!.search?.candidates.find((candidate) => candidate.id === old)?.outcome).toBe('sent')
    expect(event!.kind === 'prompt' && event!.sent.line).toContain(`#${old}`)
  })

  test('a held-out prompt is traced as held out, with no search', async () => {
    const trace = watched()
    await handler(trace, { holdout: { on: () => true, pick: () => true } })(prompt('anything at all'))
    await tick()
    expect(events(trace)).toMatchObject([{ kind: 'prompt', hook: { heldOut: true }, search: null, sent: { ids: [] } }])
  })

  test('with no debug watcher connected nothing is traced, since a watcher starts from now', async () => {
    const trace = createTraceBuffer()
    await handler(trace)(startBody())
    await tick()
    expect(trace.read({ after: 0, host: null, project: null }, 0).events).toEqual([])
  })

  test('the answer is the same with the trace on and off', async () => {
    seedObservation(temp.store, { sessionId: session, projectKey, host: 'opencode', title: 'Route serves stored packs', at: T0 })
    const plain = await handler()(startBody('cc-a'))
    const traced = await handler(watched())(startBody('cc-b'))
    expect(traced).toEqual(plain)
  })
})

describe('a prompt the impact test holds back', () => {
  const held = (extra: Partial<Parameters<typeof contextHandler>[0]> = {}) => contextHandler({
    db: temp.store.db, projectKeyFor: () => ({ key: projectKey }), log: (line) => logs.push(line), now: () => T0, holdout: { on: () => true, pick: () => true }, ...extra,
  } as Parameters<typeof contextHandler>[0])
  const ask = (prompt: string) => ({ host: 'claude-code', cwd: projectKey, hostSessionId: 'cc-1', channel: 'prompt' as const, prompt })
  const readiness = () => rows("SELECT held_out AS held, memory_ready AS ready, observation_ids AS ids, tokens FROM injections WHERE channel = 'prompt'")

  test('says whether there was memory to hold back, and gives none of it', async () => {
    const id = seedOtherSessionMemory()
    const answer = await held()(ask('csv parser quotes'))
    expect(answer).toMatchObject({ text: '', observationIds: [], display: { heldOut: true } })
    expect(readiness()).toEqual([{ held: 1, ready: 1, ids: '[]', tokens: 0 }])
    // The same memory still arrives with the next prompt that is not held back.
    expect((await held({ holdout: { on: () => false } })(ask('csv parser quotes'))).observationIds).toEqual([id])
  })

  test('with nothing to hold back it says so', async () => {
    await held()(ask('csv parser quotes'))
    expect(readiness()).toEqual([{ held: 1, ready: 0, ids: '[]', tokens: 0 }])
  })

  test('an answer that would have come too late counts as none', async () => {
    seedOtherSessionMemory()
    await held()({ ...ask('csv parser quotes'), sentAt: T0 - 60_000 })
    expect(readiness()).toMatchObject([{ held: 1, ready: 0 }])
  })
})

test('GET /watch/debug shows a prompt the daemon answered, through the real server', async () => {
  const other = upsertSession(temp.store.db, { host: 'opencode', hostSessionId: 'oc-9', projectKey, cwd: projectKey, occurredAt: T0 - 10_000 })
  const old = seedObservation(temp.store, { sessionId: other, projectKey, host: 'opencode', title: 'CSV parser drops quotes', at: T0 - 5_000 })
  start()
  const debug = async (query: string) => (await (await fetch(url(`/watch/debug${query}`), { headers: { authorization: `Bearer ${token()}` } })).json()) as { cursor: number; events: Record<string, unknown>[] }
  const first = await debug('')
  await post('/context', { host: 'claude-code', cwd: projectKey, hostSessionId: 'cc-1', channel: 'prompt', prompt: 'why does the csv parser drop quotes?' })
  await Bun.sleep(10)
  const next = await debug(`?after=${first.cursor}&project=route-repo`)
  expect(next.events).toMatchObject([{ kind: 'prompt', host: 'claude-code', project: 'route-repo', sent: { ids: [old] } }])
})

test('a prompt from a folder whose key was merged into another is answered from the key it merged into', async () => {
  const old = 'github.com/me/shared-agent-memory'
  upsertProject(temp.store.db, { key: old, kind: 'git-remote', displayName: 'shared-agent-memory' }, T0)
  temp.store.db.query('UPDATE projects SET merged_into = ? WHERE key = ?').run(projectKey, old)
  seedObservation(temp.store, { sessionId: session, projectKey, host: 'opencode', title: 'Kept under the key it merged into', at: T0 })
  const handler = contextHandler({ db: temp.store.db, projectKeyFor: () => ({ key: old, kind: 'git-remote', displayName: 'shared-agent-memory' }), log: () => {}, now: () => T0 })
  await handler({ host: 'claude-code', cwd: '/w', hostSessionId: 'merged-1', channel: 'session_start' })
  expect(rows("SELECT project_key AS key FROM injections WHERE host_session_id = 'merged-1'")).toEqual([{ key: projectKey }])
})

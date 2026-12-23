import { afterEach, beforeEach, expect, test } from 'bun:test'
import type { BatchOutcome } from '../../../resources/observer/process'
import { type TempStore, T0, openTempStore, seedEvent, seedSession } from '../../../resources/tests/observer/test-support'
import { DEFAULT_SCHEDULE, type DueReason, LEGACY_SCHEDULE, PARKED_MS, createObserverScheduler, dueReason, parseIdleMs, parseMaxWaitMs, scheduleForHost, shouldObserve } from '../../daemon/observer-scheduler'

let temp: TempStore
let clock: number
let started: number[]
let release: Map<number, () => void>
beforeEach(() => {
  temp = openTempStore('sam-observer-sched-')
  clock = T0
  started = []
  release = new Map()
})
afterEach(() => temp.cleanup())

/** A fake batch that marks the session's events done when released, like a real success would. */
function processSession(sessionId: number): Promise<BatchOutcome> {
  started.push(sessionId)
  return new Promise((resolve) => {
    release.set(sessionId, () => {
      temp.store.db.run(`UPDATE events SET observer_state = 'done' WHERE session_id = ${sessionId}`)
      resolve({ status: 'succeeded', runId: 1, events: 1, echoes: 0, droppedRelations: 0, observations: 0, inserted: 0, downgraded: 0, summary: false, links: 0, contradicted: 0 })
    })
  })
}

function scheduler(logs: string[] = []) {
  return createObserverScheduler({ db: temp.store.db, processSession, now: () => clock, log: (line) => logs.push(line) })
}

function busySession(name: string, events: number, kind: 'tool_result' | 'turn_end' = 'tool_result'): number {
  const session = seedSession(temp.store, 'claude-code', name, clock)
  for (let i = 0; i < events; i += 1) seedEvent(temp.store, session, { kind: i === events - 1 ? kind : 'tool_result', at: clock, tool: { name: 'Bash', output: 'x' } })
  return session
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

test('a turn_end triggers a batch at once; a few fresh events without a boundary wait', () => {
  const quiet = busySession('quiet', 3)
  const turn = busySession('turn', 2, 'turn_end')
  scheduler().tick()
  expect(started).toEqual([turn])
  expect(started).not.toContain(quiet)
})

test('8 pending events trigger a batch without a boundary', () => {
  const seven = busySession('seven', 7)
  const eight = busySession('eight', 8)
  scheduler().tick()
  expect(started).toEqual([eight])
  expect(started).not.toContain(seven)
})

test('a session quiet for 60 s triggers a batch', () => {
  const session = busySession('quiet', 2)
  const s = scheduler()
  clock += 59_999
  s.tick()
  expect(started).toEqual([])
  clock += 1
  s.tick()
  expect(started).toEqual([session])
})

test('a session idle for 30 min with no ended_at is ended and gets its final batch', async () => {
  const session = busySession('opencode-quit', 1)
  const logs: string[] = []
  const s = scheduler(logs)
  clock += DEFAULT_SCHEDULE.sessionIdleMs
  s.tick()
  expect(temp.store.db.query('SELECT ended_at FROM sessions WHERE id = $id').get({ id: session })).toEqual({ ended_at: T0 })
  expect(logs).toContain(`observer ended idle sessions=${session}`)
  expect(started).toEqual([session])
  release.get(session)!()
  await s.whenIdle()
})

test('at most one call per session and two overall; a finished slot goes to the next due session', async () => {
  const sessions = ['a', 'b', 'c'].map((name) => busySession(name, 1, 'turn_end'))
  const s = scheduler()
  s.tick()
  s.tick()
  expect(started).toEqual([sessions[0]!, sessions[1]!])
  expect(s.inFlight().sort()).toEqual([sessions[0]!, sessions[1]!])

  seedEvent(temp.store, sessions[0]!, { kind: 'turn_end', at: clock })
  s.tick()
  expect(started).toHaveLength(2)

  release.get(sessions[1]!)!()
  await flush()
  expect(started).toEqual([sessions[0]!, sessions[1]!, sessions[2]!])
  release.get(sessions[0]!)!()
  release.get(sessions[2]!)!()
  await s.whenIdle()
  expect(s.inFlight()).toEqual([])
})

test('a crashed batch is logged by error name and frees its slot', async () => {
  busySession('a', 1, 'turn_end')
  const logs: string[] = []
  const s = createObserverScheduler({ db: temp.store.db, processSession: async () => { throw new RangeError('payload text here') }, now: () => clock, log: (line) => logs.push(line) })
  s.tick()
  await s.whenIdle()
  expect(logs).toEqual(['observer session=1 crashed error=RangeError'])
})

test('shouldObserve and KINFOLD_SESSION_IDLE_MS parsing', () => {
  const base = { sessionId: 1, host: 'claude-code', retryable: 1, hasBoundary: false, lastEventAt: T0, endedAt: null }
  expect(shouldObserve(base, T0, DEFAULT_SCHEDULE)).toBe(false)
  expect(shouldObserve({ ...base, endedAt: T0 }, T0, DEFAULT_SCHEDULE)).toBe(true)
  expect(parseIdleMs(undefined)).toBe(30 * 60_000)
  expect(parseIdleMs('1000')).toBe(1_000)
  expect(() => parseIdleMs('-5')).toThrow('KINFOLD_SESSION_IDLE_MS')
})

/** A session whose tool results keep trickling in every 10 s, so it is never quiet and never reaches 8 pending. */
function trickle(name: string): number {
  return seedSession(temp.store, 'claude-code', name, clock)
}

function addResult(session: number): void {
  seedEvent(temp.store, session, { kind: 'tool_result', at: clock, tool: { name: 'Bash', output: 'x' } })
}

test('a pending event that waited maxWaitMs starts a mid-turn batch, reason waited', async () => {
  const session = trickle('long-turn')
  const reasons: string[] = []
  const s = createObserverScheduler({ db: temp.store.db, processSession, now: () => clock, onStart: (_, reason) => reasons.push(reason) })
  addResult(session)
  for (let waited = 10_000; waited < DEFAULT_SCHEDULE.maxWaitMs; waited += 10_000) {
    clock += 10_000
    if (waited % 30_000 === 0) addResult(session)
    s.tick()
  }
  expect(started).toEqual([])
  clock = T0 + DEFAULT_SCHEDULE.maxWaitMs
  s.tick()
  expect(started).toEqual([session])
  expect(reasons).toEqual(['waited'])
  release.get(session)!()
  await s.whenIdle()
})

test('waited starts are capped per turn and the cap resets after a turn_end batch', async () => {
  const session = trickle('capped')
  const reasons: string[] = []
  const s = createObserverScheduler({ db: temp.store.db, processSession, now: () => clock, onStart: (_, reason) => reasons.push(reason), config: { maxWaitMs: 1_000 } })
  const step = async (kind: 'tool_result' | 'turn_end' = 'tool_result'): Promise<void> => {
    seedEvent(temp.store, session, { kind, at: clock, tool: { name: 'Bash', output: 'x' } })
    clock += 1_000
    s.tick()
    release.get(session)?.()
    release.delete(session)
    await flush()
  }
  for (let i = 0; i < 5; i += 1) await step()
  expect(reasons).toEqual(['waited', 'waited'])
  await step('turn_end')
  expect(reasons).toEqual(['waited', 'waited', 'boundary'])
  await step()
  expect(reasons).toEqual(['waited', 'waited', 'boundary', 'waited'])
  await s.whenIdle()
})

test('an ended session that gets new events is live again; the legacy rule ran each one at once', () => {
  const session = busySession('resumed', 1)
  temp.store.db.run(`UPDATE sessions SET ended_at = ${clock - 1}`)
  const stats = { sessionId: session, host: 'claude-code', retryable: 1, hasBoundary: false, lastEventAt: clock, endedAt: clock - 1, oldestPendingAt: clock }
  expect(dueReason(stats, clock, DEFAULT_SCHEDULE)).toBeNull()
  expect(dueReason(stats, clock, LEGACY_SCHEDULE)).toBe('ended')
  expect(dueReason({ ...stats, lastEventAt: clock - 1 }, clock, DEFAULT_SCHEDULE)).toBe('ended')
  scheduler().tick()
  expect(started).toEqual([])
})

test('due reasons keep their order, and KINFOLD_OBSERVER_MAX_WAIT_MS parses like KINFOLD_SESSION_IDLE_MS', () => {
  const base = { sessionId: 1, host: 'claude-code', retryable: 8, hasBoundary: true, lastEventAt: T0, endedAt: null, oldestPendingAt: T0 }
  expect(dueReason(base, T0, DEFAULT_SCHEDULE)).toBe('boundary')
  expect(dueReason({ ...base, hasBoundary: false }, T0, DEFAULT_SCHEDULE)).toBe('count')
  expect(dueReason({ ...base, hasBoundary: false, retryable: 1 }, T0 + 60_000, DEFAULT_SCHEDULE)).toBe('quiet')
  expect(dueReason({ ...base, hasBoundary: false, retryable: 1, lastEventAt: T0 + 75_000 }, T0 + 75_000, DEFAULT_SCHEDULE)).toBe('waited')
  expect(dueReason({ ...base, hasBoundary: false, retryable: 1, lastEventAt: T0 + 75_000 }, T0 + 75_000, DEFAULT_SCHEDULE, 2)).toBeNull()
  expect(dueReason({ ...base, hasBoundary: false, retryable: 1, lastEventAt: T0 + 75_000, oldestPendingAt: null }, T0 + 75_000, DEFAULT_SCHEDULE)).toBeNull()
  expect(parseMaxWaitMs(undefined)).toBe(75_000)
  expect(parseMaxWaitMs('30000')).toBe(30_000)
  expect(() => parseMaxWaitMs('soon')).toThrow('KINFOLD_OBSERVER_MAX_WAIT_MS')
})

function seedDue(host: string, name: string, at: number): number {
  const session = seedSession(temp.store, host, name, at)
  seedEvent(temp.store, session, { kind: 'turn_end', at, promptNumber: 1, assistantText: 'x' })
  return session
}

/** Ticks, waits for every started batch, and lets a finish re-tick settle. */
async function round(s: ReturnType<typeof createObserverScheduler>): Promise<void> {
  s.tick()
  await s.whenIdle()
  await flush()
  await s.whenIdle()
}

test('blocked sessions are parked, so a healthy host still runs and they are not retried before PARKED_MS', async () => {
  const b1 = seedDue('codex', 'b1', clock)
  const b2 = seedDue('codex', 'b2', clock + 1)
  const healthy = seedDue('claude-code', 'ok', clock + 2)
  clock += 10
  const calls: number[] = []
  const s = createObserverScheduler({
    db: temp.store.db,
    now: () => clock,
    processSession: async (sessionId) => {
      calls.push(sessionId)
      if (sessionId !== healthy) return { status: 'blocked', errorClass: 'safety_check_failed' }
      temp.store.db.run(`UPDATE events SET observer_state = 'done' WHERE session_id = ${sessionId}`)
      return { status: 'idle' }
    },
  })
  await round(s)
  await round(s)
  expect(calls.slice(0, 2).sort()).toEqual([b1, b2].sort())
  expect(calls).toContain(healthy)
  for (let i = 0; i < 5; i += 1) {
    clock += 10_000
    await round(s)
  }
  expect(clock - T0).toBeLessThan(PARKED_MS)
  expect(calls.filter((id) => id === b1)).toHaveLength(1)
  expect(calls.filter((id) => id === b2)).toHaveLength(1)
})

test('a disabled session is parked like a blocked one, and tried again once PARKED_MS has passed', async () => {
  const session = seedDue('claude-code', 'off', clock)
  const calls: number[] = []
  const s = createObserverScheduler({
    db: temp.store.db,
    now: () => clock,
    processSession: async (sessionId) => {
      calls.push(sessionId)
      return { status: 'disabled' }
    },
  })
  await round(s)
  clock += PARKED_MS - 1
  await round(s)
  expect(calls).toEqual([session])
  clock += 1
  await round(s)
  expect(calls).toEqual([session, session])
})

const live = { sessionId: 1, host: 'claude-code', retryable: 1, hasBoundary: false, lastEventAt: T0, endedAt: null, oldestPendingAt: T0 }
const DUE_FOR = {
  boundary: { ...live, hasBoundary: true },
  count: { ...live, retryable: DEFAULT_SCHEDULE.batchAtEvents },
  quiet: { ...live },
  waited: { ...live, lastEventAt: T0 + DEFAULT_SCHEDULE.maxWaitMs },
}
const NOW = T0 + DEFAULT_SCHEDULE.maxWaitMs

test.each(['boundary', 'count', 'quiet', 'waited'] as const)('a default session is due for %s and a save session is not', (reason) => {
  expect(dueReason(DUE_FOR[reason], NOW, DEFAULT_SCHEDULE, 0)).toBe(reason)
  expect(dueReason(DUE_FOR[reason], NOW, DEFAULT_SCHEDULE, 0, 'save')).toBeNull()
})

test('a save session is due once ended, by session_end or by the idle rule', () => {
  expect(dueReason({ ...live, endedAt: NOW - 1, lastEventAt: NOW - 1 }, NOW, DEFAULT_SCHEDULE, 0, 'save')).toBe('ended')
  expect(dueReason({ ...live, hasBoundary: true, endedAt: NOW - 1, lastEventAt: NOW - 1 }, NOW, DEFAULT_SCHEDULE, 0, 'save')).toBe('ended')
})

test('a save session that got events after its end is not due until it ends again', () => {
  expect(dueReason({ ...live, endedAt: NOW - 10_000, lastEventAt: NOW - 5_000 }, NOW, DEFAULT_SCHEDULE, 0, 'save')).toBeNull()
})

test('the scheduler starts an ended save session again after each success until nothing is pending', async () => {
  const session = seedSession(temp.store, 'claude-code', 'save-drain', clock)
  for (let i = 0; i < 120; i += 1) addResult(session)
  temp.store.db.run('UPDATE sessions SET ended_at = $at WHERE id = $id', { at: clock, id: session })
  const starts: [number, DueReason][] = []
  const s = createObserverScheduler({
    db: temp.store.db,
    now: () => clock,
    scheduleFor: () => 'save',
    onStart: (id, reason) => starts.push([id, reason]),
    processSession: async (id) => {
      temp.store.db.run(
        `UPDATE events SET observer_state = 'done' WHERE event_id IN (SELECT event_id FROM events WHERE session_id = ${id} AND observer_state = 'pending' ORDER BY occurred_at, event_id LIMIT 50)`,
      )
      return { status: 'succeeded', runId: 1, events: 50, echoes: 0, droppedRelations: 0, observations: 0, inserted: 0, downgraded: 0, summary: false, links: 0, contradicted: 0 }
    },
  })
  await round(s)
  expect(starts).toEqual([[session, 'ended'], [session, 'ended'], [session, 'ended']])
})

test('a live save session is left alone by the scheduler while a default one runs', () => {
  const saved = busySession('saved', 1, 'turn_end')
  const normal = seedDue('opencode', 'normal', clock)
  createObserverScheduler({ db: temp.store.db, processSession, now: () => clock, scheduleFor: (host) => (host === 'claude-code' ? 'save' : 'default') }).tick()
  expect(started).toEqual([normal])
  expect(started).not.toContain(saved)
})

test('the scheduler resolves each host once per tick', () => {
  for (const name of ['a', 'b', 'c']) busySession(name, 1, 'turn_end')
  const asked: string[] = []
  createObserverScheduler({ db: temp.store.db, processSession, now: () => clock, config: { maxGlobal: 10 }, scheduleFor: (host) => (asked.push(host), 'default') }).tick()
  expect(asked).toEqual(['claude-code'])
})

function seedHost(host: string, provider: string, enabled: number, schedule: string): void {
  temp.store.db.run(
    'INSERT INTO observer_settings (host, provider, model, credential_ref, enabled, schedule, updated_at) VALUES ($host, $provider, $model, NULL, $enabled, $schedule, 1)',
    { host, provider, model: 'haiku', enabled, schedule },
  )
}

test('scheduleForHost is default for an off agent and for a row that does not resolve', () => {
  seedHost('off-host', 'claude-cli', 0, 'save')
  seedHost('bad-provider-host', 'mystery', 1, 'save')
  seedHost('save-host', 'claude-cli', 1, 'save')
  expect(scheduleForHost(temp.store.db, 'off-host')).toBe('default')
  expect(scheduleForHost(temp.store.db, 'bad-provider-host')).toBe('default')
  expect(scheduleForHost(temp.store.db, 'save-host')).toBe('save')
  expect(scheduleForHost(temp.store.db, 'unconfigured-host')).toBe('default')
})

test('a resumed save session is due again once it has been idle for sessionIdleMs', () => {
  const resumed = { ...live, endedAt: NOW - 2 * DEFAULT_SCHEDULE.sessionIdleMs, lastEventAt: NOW - 50_000 }
  expect(dueReason(resumed, NOW, DEFAULT_SCHEDULE, 0, 'save')).toBeNull()
  expect(dueReason({ ...resumed, lastEventAt: NOW - DEFAULT_SCHEDULE.sessionIdleMs + 1 }, NOW, DEFAULT_SCHEDULE, 0, 'save')).toBeNull()
  expect(dueReason({ ...resumed, lastEventAt: NOW - DEFAULT_SCHEDULE.sessionIdleMs }, NOW, DEFAULT_SCHEDULE, 0, 'save')).toBe('ended')
})

test('the scheduler observes a save session that was idle-ended, resumed, and went idle again', () => {
  const session = seedSession(temp.store, 'claude-code', 'save-resumed', clock)
  addResult(session)
  const reasons: DueReason[] = []
  const s = createObserverScheduler({ db: temp.store.db, processSession, now: () => clock, scheduleFor: () => 'save', onStart: (_, reason) => reasons.push(reason) })
  clock += DEFAULT_SCHEDULE.sessionIdleMs
  s.tick()
  expect(reasons).toEqual(['ended'])
  release.get(session)!()
  return s.whenIdle().then(() => {
    release.delete(session)
    addResult(session)
    s.tick()
    expect(reasons).toEqual(['ended'])
    clock += DEFAULT_SCHEDULE.sessionIdleMs - 1
    s.tick()
    expect(reasons).toEqual(['ended'])
    clock += 1
    s.tick()
    expect(reasons).toEqual(['ended', 'ended'])
    release.get(session)!()
    return s.whenIdle()
  })
})

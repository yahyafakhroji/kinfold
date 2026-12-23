import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type TempStore, T0, fakeRunner, openTempStore, seedEvent, seedSession } from '../../../resources/tests/observer/test-support'
import type { CredentialProvider } from '../../../resources/secrets/credentials'
import { LEGACY_FINGERPRINT_SCHEME, MASTER_FINGERPRINT_SCHEME } from '../../../resources/secrets/fingerprint'
import { MAX_OBSERVER_ATTEMPTS, finishRun, startRun } from '../../../resources/store/observer-store'
import { upsertObserverSettings } from '../../../resources/store/observer-settings-store'
import { providerBackoff } from '../../../resources/observer/backoff'
import { startDaemon } from '../../daemon/daemon'
import { BACKOFF_HOSTS_WINDOW_MS, CREDENTIAL_RECHECK_MS, checkFailedResets, createResetMemo } from '../../daemon/failed-reset'

const HMAC_KEY = 'ef'.repeat(32)
const LEGACY_KEY = { key: HMAC_KEY, scheme: LEGACY_FINGERPRINT_SCHEME }
const KEY_V1 = 'sk-or-v1-first-key-0000000000000000'
const KEY_V2 = 'sk-or-v1-second-key-111111111111111'

let temp: TempStore
let logs: string[]
let credential: string | null
const credentials: CredentialProvider = { get: () => credential }

beforeEach(() => {
  temp = openTempStore('sam-failed-reset-')
  logs = []
  credential = null
})
afterEach(() => temp.cleanup())

/** One opencode and one claude-code session, each with an exhausted failed event and one at attempt 1. */
function seedStuck(): { opencode: number; claude: number } {
  const opencode = seedSession(temp.store, 'opencode', 'oc-1')
  const claude = seedSession(temp.store, 'claude-code', 'cc-1')
  for (const session of [opencode, claude]) {
    seedEvent(temp.store, session, { kind: 'turn_end', at: T0 })
    seedEvent(temp.store, session, { kind: 'turn_end', at: T0 + 1 })
  }
  temp.store.db.run(`UPDATE events SET observer_state = 'failed', observer_attempts = ${MAX_OBSERVER_ATTEMPTS}, observer_retry_at = 1`)
  temp.store.db.run(`UPDATE events SET observer_attempts = 1 WHERE occurred_at = ${T0 + 1}`)
  return { opencode, claude }
}

const check = () => checkFailedResets({ db: temp.store.db, credentials, fingerprintKey: LEGACY_KEY, now: () => T0, log: (line) => logs.push(line) })
const states = (sessionId: number) =>
  temp.store.db.query(`SELECT observer_state AS state, observer_attempts AS attempts FROM events WHERE session_id = ${sessionId} ORDER BY occurred_at`).all()
const setSettings = (host: string, model: string) =>
  temp.store.db.query(
    `INSERT INTO observer_settings (host, provider, model, credential_ref, enabled, updated_at) VALUES ($host, 'openrouter', $model, NULL, 1, 1)
     ON CONFLICT (host) DO UPDATE SET model = excluded.model`,
  ).run({ host, model })

test('the first check records a baseline and resets nothing', () => {
  const { opencode } = seedStuck()
  expect(check()).toEqual([])
  expect(states(opencode)).toEqual([{ state: 'failed', attempts: 3 }, { state: 'failed', attempts: 1 }])
  expect(temp.store.db.query('SELECT host, credential FROM observer_fingerprints ORDER BY host').all()).toEqual([
    { host: 'claude-code', credential: 'none' },
    { host: 'opencode', credential: 'missing' },
  ])
})

test('a new credential ends the backoff of a provider whose events wait as pending', () => {
  const opencode = seedSession(temp.store, 'opencode', 'oc-1')
  seedEvent(temp.store, opencode, { kind: 'turn_end', at: T0 })
  const id = startRun(temp.store.db, { sessionId: opencode, host: 'opencode', provider: 'openrouter', model: 'openrouter/auto', eventCount: 1, startedAt: T0 - 10_000 })
  finishRun(temp.store.db, id, 'failed', 'credential_missing: no keychain entry for openrouter', T0 - 9_000)
  expect(providerBackoff(temp.store.db, 'openrouter')).not.toBeNull()
  check()
  expect(providerBackoff(temp.store.db, 'openrouter')).not.toBeNull()
  credential = KEY_V1
  expect(check()).toEqual([{ host: 'opencode', reason: 'credential', events: 0 }])
  expect(providerBackoff(temp.store.db, 'openrouter')).toBeNull()
})

test('an unchanged credential and unchanged settings reset nothing', () => {
  const { opencode } = seedStuck()
  credential = KEY_V1
  check()
  expect(check()).toEqual([])
  expect(states(opencode)[0]).toEqual({ state: 'failed', attempts: 3 })
})

test('a credential change resets that host\'s exhausted events only, attempts back to 0', () => {
  const { opencode, claude } = seedStuck()
  check()
  credential = KEY_V1
  expect(check()).toEqual([{ host: 'opencode', reason: 'credential', events: 1 }])
  expect(states(opencode)).toEqual([{ state: 'pending', attempts: 0 }, { state: 'failed', attempts: 1 }])
  expect(states(claude)[0]).toEqual({ state: 'failed', attempts: 3 })

  temp.store.db.run(`UPDATE events SET observer_state = 'failed', observer_attempts = ${MAX_OBSERVER_ATTEMPTS} WHERE session_id = ${opencode}`)
  credential = KEY_V2
  expect(check()).toEqual([{ host: 'opencode', reason: 'credential', events: 2 }])
  expect(logs).toContain('observer reset host=opencode reason=credential events=1')
})

test('a settings change for the host resets its exhausted events', () => {
  const { claude, opencode } = seedStuck()
  check()
  setSettings('claude-code', 'some/other-model')
  expect(check()).toEqual([{ host: 'claude-code', reason: 'settings+credential', events: 1 }])
  expect(states(claude)[0]).toEqual({ state: 'pending', attempts: 0 })
  expect(states(opencode)[0]).toEqual({ state: 'failed', attempts: 3 })

  temp.store.db.run(`UPDATE events SET observer_state = 'failed', observer_attempts = ${MAX_OBSERVER_ATTEMPTS} WHERE session_id = ${claude}`)
  setSettings('claude-code', 'a/third-model')
  expect(check()).toEqual([{ host: 'claude-code', reason: 'settings', events: 2 }])
})

test('neither the credential nor its fingerprint input reaches the store or the logs', () => {
  seedStuck()
  credential = KEY_V1
  check()
  credential = KEY_V2
  check()
  const stored = JSON.stringify(temp.store.db.query('SELECT * FROM observer_fingerprints').all())
  for (const secret of [KEY_V1, KEY_V2]) {
    expect(stored).not.toContain(secret)
    expect(logs.join('\n')).not.toContain(secret)
  }
})

test('a failing credential lookup is not a change: the host is skipped until the next check', () => {
  const { opencode } = seedStuck()
  credential = KEY_V1
  check()
  const broken: CredentialProvider = { get: () => { throw new Error('keychain locked') } }
  expect(checkFailedResets({ db: temp.store.db, credentials: broken, fingerprintKey: LEGACY_KEY, log: (line) => logs.push(line) })).toEqual([])
  expect(logs).toContain('observer reset check host=opencode skipped: credential lookup failed')
  expect(states(opencode)[0]).toEqual({ state: 'failed', attempts: 3 })
})

test('the daemon runs the check on start: a key added while it was down retries the stuck events', async () => {
  const { opencode } = seedStuck()
  const runner = fakeRunner([new Error('still failing')])
  const options = { runnerFor: () => runner, credentials, tickMs: 60_000, resetCheckMs: 60_000 }
  const first = startDaemon({ dataDir: temp.dataDir, port: 0, fallbackDrainMs: 60_000, log: (line) => logs.push(line), observer: options })
  await first.stop()
  credential = KEY_V1
  const second = startDaemon({ dataDir: temp.dataDir, port: 0, fallbackDrainMs: 60_000, log: (line) => logs.push(line), observer: options })
  await second.observer!.whenIdle()
  await second.stop()

  expect(logs).toContain('observer reset host=opencode reason=credential events=1')
  expect(states(opencode)[0]).not.toEqual({ state: 'failed', attempts: 3 })
})

test('while the fingerprint key is unknown (Keychain locked), credential hosts are skipped and nothing resets', () => {
  const { opencode } = seedStuck()
  credential = KEY_V1
  check()
  credential = KEY_V2
  expect(checkFailedResets({ db: temp.store.db, credentials, fingerprintKey: null, log: (line) => logs.push(line) })).toEqual([])
  expect(logs).toContain('observer reset check host=opencode skipped: hmac key unavailable')
  expect(states(opencode)[0]).toEqual({ state: 'failed', attempts: 3 })
})

test('moving from hmac.key to the master key re-baselines the fingerprint instead of resetting', () => {
  const { opencode } = seedStuck()
  credential = KEY_V1
  check()
  const master = { key: 'ab'.repeat(32), scheme: MASTER_FINGERPRINT_SCHEME }
  const underMaster = () => checkFailedResets({ db: temp.store.db, credentials, fingerprintKey: master, log: (line) => logs.push(line) })
  expect(underMaster()).toEqual([])
  expect(states(opencode)[0]).toEqual({ state: 'failed', attempts: 3 })
  const stored = temp.store.db.query("SELECT credential FROM observer_fingerprints WHERE host = 'opencode'").get() as { credential: string }
  expect(stored.credential).toStartWith(`${MASTER_FINGERPRINT_SCHEME}:`)
  credential = KEY_V2
  expect(underMaster()).toEqual([{ host: 'opencode', reason: 'credential', events: 1 }])
})

test('a running daemon reads the key store once per recheck interval, sees a new credential after it, and logs a skip once', () => {
  const { opencode } = seedStuck()
  credential = KEY_V1
  let reads = 0
  let now = T0
  let broken = false
  const counting: CredentialProvider = {
    get: (ref) => {
      reads += 1
      if (broken) throw new Error('keychain locked')
      return credentials.get(ref)
    },
  }
  const memo = createResetMemo()
  const tick = () => checkFailedResets({ db: temp.store.db, credentials: counting, fingerprintKey: LEGACY_KEY, now: () => now, memo, log: (line) => logs.push(line) })
  tick()
  const perCheck = reads
  expect(perCheck).toBeGreaterThan(0)
  for (let step = 0; step < 3; step += 1) {
    now += 30_000
    expect(tick()).toEqual([])
  }
  // Four checks in under two minutes: the key store was asked for the first only.
  expect(reads).toBe(perCheck)

  // The key is replaced. The checks inside the interval still hold the old fingerprint; the first one after it resets.
  credential = KEY_V2
  now = T0 + CREDENTIAL_RECHECK_MS + 1
  expect(tick()).toEqual([{ host: 'opencode', reason: 'credential', events: 1 }])
  expect(reads).toBe(perCheck * 2)
  expect(states(opencode)[0]).toEqual({ state: 'pending', attempts: 0 })

  // A key store that stops answering is said once, not every 30 s, and said again after it has worked in between.
  temp.store.db.run(`UPDATE events SET observer_state = 'failed', observer_attempts = ${MAX_OBSERVER_ATTEMPTS}`)
  broken = true
  const skips = (): number => logs.filter((line) => line === 'observer reset check host=opencode skipped: credential lookup failed').length
  for (let step = 1; step <= 3; step += 1) {
    now = T0 + (step + 1) * (CREDENTIAL_RECHECK_MS + 1)
    tick()
  }
  expect(skips()).toBe(1)
  broken = false
  now += CREDENTIAL_RECHECK_MS + 1
  tick()
  broken = true
  now += CREDENTIAL_RECHECK_MS + 1
  tick()
  expect(skips()).toBe(2)
})

test('the hosts of a backing-off provider are read from recent runs only', () => {
  const old = seedSession(temp.store, 'cursor', 'cu-old')
  const recent = seedSession(temp.store, 'opencode', 'oc-1')
  const run = (sessionId: number, host: string, startedAt: number): void => {
    const id = startRun(temp.store.db, { sessionId, host, provider: 'openrouter', model: 'openrouter/auto', eventCount: 1, startedAt })
    finishRun(temp.store.db, id, 'failed', 'credential_missing: no keychain entry for openrouter', startedAt + 1_000)
  }
  run(old, 'cursor', T0 - BACKOFF_HOSTS_WINDOW_MS - 60_000)
  run(recent, 'opencode', T0 - 10_000)
  expect(providerBackoff(temp.store.db, 'openrouter')).not.toBeNull()
  credential = KEY_V1
  check()
  const baselined = temp.store.db.query('SELECT host FROM observer_fingerprints ORDER BY host').all()
  expect(baselined).toEqual([{ host: 'opencode' }])
})

test.each(['default', 'save'] as const)('a fingerprint stored before schedules existed does not reset a host whose row now has schedule %s', (schedule) => {
  const { claude } = seedStuck()
  temp.store.db.run(
    `INSERT INTO observer_settings (host, provider, model, credential_ref, enabled, schedule, updated_at) VALUES ('claude-code', 'claude-cli', 'haiku', NULL, 1, '${schedule}', 1)`,
  )
  temp.store.db.run(
    `INSERT INTO observer_fingerprints (host, settings, credential, checked_at) VALUES ('claude-code', '["claude-cli","haiku",null,true,null]', 'none', 1)`,
  )
  expect(check()).toEqual([])
  expect(states(claude)[0]).toEqual({ state: 'failed', attempts: 3 })
})

test('a new key for a fallback alone ends the wait of its provider, and the first sight of one does not', () => {
  const { db } = temp.store
  upsertObserverSettings(db, { host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, fallback: { provider: 'openrouter', model: 'a/b', credentialRef: null } }, 1)
  const session = seedSession(temp.store, 'claude-code', 'cc-1')
  for (const [provider, error] of [['claude-cli', 'rate_limited: x'], ['openrouter', 'credential_missing: no keychain entry for openrouter']] as const) {
    const id = startRun(db, { sessionId: session, host: 'claude-code', provider, model: 'm', eventCount: 1, startedAt: T0 - 10_000 })
    finishRun(db, id, 'failed', error, T0 - 9_000)
  }
  check()
  expect(providerBackoff(db, 'openrouter')).not.toBeNull()
  check()
  expect(providerBackoff(db, 'openrouter')).not.toBeNull()
  credential = KEY_V1
  expect(check()).toEqual([])
  expect(providerBackoff(db, 'openrouter')).toBeNull()
  // The main model's own wait has nothing to do with that key.
  expect(providerBackoff(db, 'claude-cli')).not.toBeNull()
  expect(logs).toContain('observer fallback key changed host=claude-code provider=openrouter')
  expect(logs.join('\n')).not.toContain(KEY_V1)
})

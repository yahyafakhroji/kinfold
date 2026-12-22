import { afterEach, beforeEach, expect, test } from 'bun:test'
import { fallbackInUse } from '../../observer/fallback'
import type { ObserverFallback, ObserverSettings } from '../../observer/types'
import { finishRun, startRun } from '../../store/observer-store'
import { type TempStore, T0, openTempStore, seedSession } from './test-support'

const LOCAL: ObserverFallback = { provider: 'openai-compatible', model: 'qwen2.5:7b', credentialRef: null, endpoint: 'http://127.0.0.1:11434/v1' }
const SETTINGS: ObserverSettings = { provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, source: 'host', fallback: LOCAL }
const AT = new Date(2026, 11, 22, 14, 59).getTime()
const RETRY_AT = AT + 60_000

let temp: TempStore
beforeEach(() => {
  temp = openTempStore('kinfold-fallback-view-')
})
afterEach(() => temp.cleanup())

function failed(provider: string, errorClass = 'rate_limited'): void {
  const session = seedSession(temp.store, 'claude-code', `s-${provider}`)
  const id = startRun(temp.store.db, { sessionId: session, host: 'claude-code', provider, model: 'm', eventCount: 1, startedAt: T0 })
  finishRun(temp.store.db, id, 'failed', `${errorClass}: seeded`, AT)
}

const inUse = (settings: ObserverSettings = SETTINGS, now: number = AT) => fallbackInUse(temp.store.db, 'claude-code', settings, now)

test('a main model out of usage is named with its next try and the model writing summaries', () => {
  failed('claude-cli')
  expect(inUse()).toEqual({
    host: 'claude-code',
    main: 'claude-cli',
    fallback: 'Local model (Ollama) · qwen2.5:7b',
    retryAt: RETRY_AT,
    line: 'claude-cli is out of usage (rate_limited); Kinfold tries it again at 2026-12-22 15:00. Until it answers, summaries go to Local model (Ollama) · qwen2.5:7b',
  })
})

test('once the retry time has passed the line says the next batch tries it', () => {
  failed('claude-cli')
  expect(inUse(SETTINGS, RETRY_AT)?.line).toBe('claude-cli is out of usage (rate_limited); Kinfold tries it again with the next batch. Until it answers, summaries go to Local model (Ollama) · qwen2.5:7b')
})

test('a healthy main model, an agent switched off or one with no fallback is not on a fallback', () => {
  expect(inUse()).toBeNull()
  failed('claude-cli')
  expect(inUse({ ...SETTINGS, enabled: false })).toBeNull()
  const { fallback: _fallback, ...alone } = SETTINGS
  expect(inUse(alone)).toBeNull()
})

test('a failure other than a usage limit puts nothing on the fallback', () => {
  failed('claude-cli', 'auth_expired')
  expect(inUse()).toBeNull()
})

test('a fallback that is waiting too is not said to be writing summaries', () => {
  failed('claude-cli')
  failed('openai-compatible')
  expect(inUse()).toBeNull()
  expect(inUse(SETTINGS, AT + 3_600_000)).toBeNull()
})

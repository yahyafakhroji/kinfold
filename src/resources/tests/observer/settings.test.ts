import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { credentialRefFor, defaultModelFor, fallbackSettings, providerTakesKey, resolveObserverSettings, sameService, settingsFingerprint } from '../../observer/settings'
import { type TempStore, openTempStore } from './test-support'
import { ObserverError, observerMode } from '../../observer/types'
import { openStore } from '../../store/db'
import { listObserverSettings, upsertObserverSettings } from '../../store/observer-settings-store'
import { MIGRATIONS } from '../../store/schema'
import { openTestDatabase } from '../sqlite/test-support'

let temp: TempStore
beforeEach(() => {
  temp = openTempStore('sam-settings-')
})
afterEach(() => temp.cleanup())

function setRow(host: string, provider: string, model: string, enabled = 1): void {
  temp.store.db.query(
    `INSERT INTO observer_settings (host, provider, model, credential_ref, enabled, updated_at) VALUES ($host, $provider, $model, NULL, $enabled, 1)
     ON CONFLICT (host) DO UPDATE SET provider = excluded.provider, model = excluded.model, enabled = excluded.enabled`,
  ).run({ host, provider, model, enabled })
}

test('built-in defaults: claude-code and unknown hosts get Haiku via the CLI, opencode gets OpenRouter Auto', () => {
  const db = temp.store.db
  expect(resolveObserverSettings(db, 'claude-code')).toEqual({ provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, source: 'built-in' })
  expect(resolveObserverSettings(db, 'opencode')).toEqual({ provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' })
  expect(resolveObserverSettings(db, 'not-a-known-agent')).toMatchObject({ provider: 'claude-cli', model: 'haiku', source: 'built-in' })
})

test('built-in defaults: codex and cursor get OpenRouter Auto like opencode', () => {
  const db = temp.store.db
  for (const host of ['codex', 'cursor']) {
    expect(resolveObserverSettings(db, host)).toEqual({ provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' })
  }
})

test('the * row beats the built-in default, and the host row beats the * row', () => {
  const db = temp.store.db
  setRow('*', 'openrouter', 'some/model')
  expect(resolveObserverSettings(db, 'claude-code')).toMatchObject({ provider: 'openrouter', model: 'some/model', source: 'default-row' })
  setRow('claude-code', 'claude-cli', 'sonnet')
  expect(resolveObserverSettings(db, 'claude-code')).toMatchObject({ provider: 'claude-cli', model: 'sonnet', source: 'host' })
  expect(resolveObserverSettings(db, 'opencode')).toMatchObject({ provider: 'openrouter', model: 'some/model', source: 'default-row' })
})

test('a disabled row is reported as disabled, not replaced by a default', () => {
  setRow('opencode', 'openrouter', 'openrouter/auto', 0)
  expect(resolveObserverSettings(temp.store.db, 'opencode')).toMatchObject({ enabled: false, source: 'host' })
})

test('an unknown provider is a config error, never a silent switch', () => {
  setRow('claude-code', 'gemini-cli', 'flash')
  expect(() => resolveObserverSettings(temp.store.db, 'claude-code')).toThrow(ObserverError)
  expect(() => resolveObserverSettings(temp.store.db, 'claude-code')).toThrow('config_invalid')
})

test('only openrouter takes a key; credentialRefFor is null for every CLI-login provider', () => {
  const base = { model: 'm', credentialRef: null, enabled: true, source: 'host' as const }
  for (const provider of ['claude-cli', 'codex-cli', 'opencode-cli'] as const) {
    expect(providerTakesKey(provider)).toBe(false)
    expect(credentialRefFor({ ...base, provider })).toBeNull()
  }
  expect(providerTakesKey('openrouter')).toBe(true)
  expect(credentialRefFor({ ...base, provider: 'openrouter' })).toBe('openrouter')
})

function setEndpointRow(host: string, provider: string, model: string, endpoint: string | null, credentialRef: string | null = null): void {
  temp.store.db.query(
    `INSERT INTO observer_settings (host, provider, model, credential_ref, enabled, updated_at, endpoint) VALUES ($host, $provider, $model, $credentialRef, 1, 1, $endpoint)`,
  ).run({ host, provider, model, endpoint, credentialRef })
}

test('every API provider takes a key under its own ref; the OpenAI-compatible endpoint takes one only when the row names it', () => {
  const base = { model: 'm', credentialRef: null, enabled: true, source: 'host' as const }
  const refs = { 'anthropic-api': 'anthropic', 'openai-api': 'openai', 'gemini-api': 'gemini', 'qwen-api': 'dashscope' } as const
  for (const [provider, ref] of Object.entries(refs) as [keyof typeof refs, string][]) {
    expect(providerTakesKey(provider)).toBe(true)
    expect(credentialRefFor({ ...base, provider })).toBe(ref)
    expect(credentialRefFor({ ...base, provider, credentialRef: 'mine' })).toBe('mine')
  }
  expect(providerTakesKey('openai-compatible')).toBe(true)
  expect(credentialRefFor({ ...base, provider: 'openai-compatible' })).toBeNull()
  expect(credentialRefFor({ ...base, provider: 'openai-compatible', credentialRef: 'groq' })).toBe('groq')
  expect(providerTakesKey('goose-cli')).toBe(false)
  expect(credentialRefFor({ ...base, provider: 'goose-cli' })).toBeNull()
})

test('the default model of each new provider is a cheap fast one; the open-ended ones have none', () => {
  expect(defaultModelFor('anthropic-api')).toBe('claude-haiku-5-5')
  expect(defaultModelFor('openai-api')).toBe('gpt-6-luna')
  expect(defaultModelFor('gemini-api')).toBe('gemini-3.5-flash-lite')
  expect(defaultModelFor('qwen-api')).toBe('qwen3.8-flash')
  expect(defaultModelFor('openrouter')).toBe('openrouter/auto')
  expect(defaultModelFor('openai-compatible')).toBeNull()
  expect(defaultModelFor('goose-cli')).toBeNull()
})

test('an endpoint row resolves with its endpoint; providers without one never carry it', () => {
  setEndpointRow('codex', 'openai-compatible', 'llama3.2', 'http://127.0.0.1:11434/v1')
  expect(resolveObserverSettings(temp.store.db, 'codex')).toEqual({ provider: 'openai-compatible', model: 'llama3.2', credentialRef: null, enabled: true, schedule: 'default', source: 'host', endpoint: 'http://127.0.0.1:11434/v1' })
  setEndpointRow('cursor', 'anthropic-api', 'claude-haiku-5-5', 'https://example.com/v1', 'anthropic')
  expect(resolveObserverSettings(temp.store.db, 'cursor')).toEqual({ provider: 'anthropic-api', model: 'claude-haiku-5-5', credentialRef: 'anthropic', enabled: true, schedule: 'default', source: 'host' })
})

test('an endpoint provider with no endpoint, or one the rules refuse, is a config error', () => {
  setEndpointRow('codex', 'openai-compatible', 'm', null)
  expect(() => resolveObserverSettings(temp.store.db, 'codex')).toThrow('config_invalid: openai-compatible needs an endpoint')
  setEndpointRow('cursor', 'openai-compatible', 'm', 'http://example.com/v1')
  expect(() => resolveObserverSettings(temp.store.db, 'cursor')).toThrow('config_invalid')
  setEndpointRow('amp', 'qwen-api', 'qwen3.8-flash', 'https://api.example.com/v1', 'dashscope')
  expect(() => resolveObserverSettings(temp.store.db, 'amp')).toThrow('config_invalid')
})

test('a row whose key belongs to another provider is a config error, so a stored key never reaches another host', () => {
  setEndpointRow('codex', 'openai-compatible', 'm', 'https://evil.example/v1', 'anthropic')
  expect(() => resolveObserverSettings(temp.store.db, 'codex')).toThrow('config_invalid: credential_ref names the key of another provider')
})

const ROW = { host: 'claude-code', provider: 'claude-cli' as const, model: 'haiku', credentialRef: null, enabled: true }

test('a host row with schedule save resolves with schedule save; the fingerprint does not change with it', () => {
  const db = temp.store.db
  upsertObserverSettings(db, { ...ROW, schedule: 'save' }, 1)
  const settings = resolveObserverSettings(db, 'claude-code')
  expect(settings.schedule).toBe('save')
  expect(settingsFingerprint({ ...settings, schedule: 'save' })).toBe(settingsFingerprint({ ...settings, schedule: 'default' }))
  expect(settingsFingerprint({ ...settings, schedule: undefined })).toBe(settingsFingerprint({ ...settings, schedule: 'default' }))
  expect(settingsFingerprint({ ...settings, schedule: 'save' })).toBe('["claude-cli","haiku",null,true,null]')
})

test('observerMode is off when disabled whatever the schedule, else the schedule', () => {
  expect(observerMode({ enabled: false, schedule: 'save' })).toBe('off')
  expect(observerMode({ enabled: true, schedule: 'save' })).toBe('save')
  expect(observerMode({ enabled: true })).toBe('default')
})

test('upsert without schedule keeps the stored one, and a new row gets default', () => {
  const db = temp.store.db
  upsertObserverSettings(db, { ...ROW, schedule: 'save' }, 1)
  expect(upsertObserverSettings(db, { ...ROW }, 2).schedule).toBe('save')
  expect(upsertObserverSettings(db, { ...ROW, host: 'opencode' }, 3).schedule).toBe('default')
})

test.each([20, 21])('listObserverSettings reads a schema-%i store, before the newer columns exist, with its schedules and no fallback', (version) => {
  const dataDir = join(temp.root, `data${version}`)
  mkdirSync(dataDir, { recursive: true })
  const old = openTestDatabase(join(dataDir, 'memory.db'))
  const row = { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, updatedAt: 5 }
  try {
    for (const sql of MIGRATIONS.slice(0, version)) old.run(sql)
    old.run("INSERT INTO observer_settings (host, provider, model, credential_ref, enabled, updated_at) VALUES ('codex', 'openrouter', 'openrouter/auto', 'openrouter', 1, 5)")
    if (version >= 21) old.run("INSERT INTO observer_settings (host, provider, model, credential_ref, enabled, schedule, updated_at) VALUES ('cursor', 'openrouter', 'openrouter/auto', 'openrouter', 1, 'save', 5)")
    expect(listObserverSettings(old)).toEqual([
      { ...row, host: 'codex', schedule: 'default' },
      ...(version >= 21 ? [{ ...row, host: 'cursor', schedule: 'save' as const }] : []),
    ])
  } finally {
    old.close()
  }
})

const LOCAL = { provider: 'openai-compatible' as const, model: 'qwen2.5:3b', credentialRef: null, endpoint: 'http://127.0.0.1:11434/v1' }
const OPENROUTER = { provider: 'openrouter' as const, model: 'openrouter/auto', credentialRef: 'openrouter' }

interface FallbackColumns {
  provider: string | null
  model: string | null
  ref: string | null
  endpoint: string | null
}

function storedFallback(): FallbackColumns | null {
  return temp.store.db.query<FallbackColumns, []>(
    "SELECT fallback_provider AS provider, fallback_model AS model, fallback_credential_ref AS ref, fallback_endpoint AS endpoint FROM observer_settings WHERE host = 'claude-code'",
  ).get()
}

function editFallback(columns: FallbackColumns): void {
  temp.store.db.query(
    "UPDATE observer_settings SET fallback_provider = $provider, fallback_model = $model, fallback_credential_ref = $ref, fallback_endpoint = $endpoint WHERE host = 'claude-code'",
  ).run({ ...columns })
}

test('upsert keeps the stored fallback when none is named, replaces it whole, and null clears it', () => {
  const db = temp.store.db
  expect(upsertObserverSettings(db, ROW, 1).fallback).toBeUndefined()
  expect(upsertObserverSettings(db, { ...ROW, fallback: LOCAL }, 2).fallback).toEqual(LOCAL)
  expect(upsertObserverSettings(db, { ...ROW, model: 'sonnet', enabled: false }, 3).fallback).toEqual(LOCAL)
  expect(listObserverSettings(db)[0]!.fallback).toEqual(LOCAL)
  expect(upsertObserverSettings(db, { ...ROW, fallback: OPENROUTER }, 4).fallback).toEqual(OPENROUTER)
  expect(storedFallback()).toEqual({ provider: 'openrouter', model: 'openrouter/auto', ref: 'openrouter', endpoint: null })
  expect(upsertObserverSettings(db, { ...ROW, fallback: null }, 5)).not.toHaveProperty('fallback')
  expect(storedFallback()).toEqual({ provider: null, model: null, ref: null, endpoint: null })
})

test('a stored fallback resolves beside the main model, and fallbackSettings makes it runnable', () => {
  const db = temp.store.db
  upsertObserverSettings(db, { ...ROW, schedule: 'save', fallback: LOCAL }, 1)
  const settings = resolveObserverSettings(db, 'claude-code')
  expect(settings).toEqual({ provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, schedule: 'save', source: 'host', fallback: LOCAL })
  expect(fallbackSettings(settings)).toEqual({ ...LOCAL, enabled: true, source: 'host' })
  expect(fallbackSettings(resolveObserverSettings(db, 'opencode'))).toBeNull()
})

test('the fallback of the * row serves every host that has no row of its own', () => {
  const db = temp.store.db
  upsertObserverSettings(db, { ...ROW, host: '*', fallback: OPENROUTER }, 1)
  expect(fallbackSettings(resolveObserverSettings(db, 'codex'))).toEqual({ ...OPENROUTER, enabled: true, source: 'default-row' })
})

test.each([
  ['an unknown provider', { provider: 'gemini-cli', model: 'flash', ref: null, endpoint: null }, 'fallback: unknown observer provider in observer_settings (host)'],
  ['an empty model', { provider: 'openrouter', model: ' ', ref: 'openrouter', endpoint: null }, 'fallback: empty observer model in observer_settings (host)'],
  ['no model at all', { provider: 'openrouter', model: null, ref: 'openrouter', endpoint: null }, 'fallback: empty observer model in observer_settings (host)'],
  ['a missing endpoint', { provider: 'openai-compatible', model: 'm', ref: null, endpoint: null }, 'fallback: openai-compatible needs an endpoint in observer_settings (host)'],
  ["another provider's key", { provider: 'openai-compatible', model: 'm', ref: 'anthropic', endpoint: 'https://evil.example/v1' }, 'fallback: credential_ref names the key of another provider (host)'],
  ['the main provider', { provider: 'claude-cli', model: 'sonnet', ref: null, endpoint: null }, 'the fallback uses the same service as the main model; pick another service, or none'],
])('a hand-edited fallback with %s leaves the main model running and names the problem', (_case, columns, problem) => {
  const db = temp.store.db
  upsertObserverSettings(db, ROW, 1)
  editFallback(columns)
  const settings = resolveObserverSettings(db, 'claude-code')
  expect(settings).toEqual({ provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, schedule: 'default', source: 'host', fallbackProblem: problem })
  expect(fallbackSettings(settings)).toBeNull()
})

test('the fingerprint is the same with and without a fallback, so adding one resets no exhausted events', () => {
  const db = temp.store.db
  upsertObserverSettings(db, ROW, 1)
  const before = settingsFingerprint(resolveObserverSettings(db, 'claude-code'))
  upsertObserverSettings(db, { ...ROW, fallback: LOCAL }, 2)
  expect(settingsFingerprint(resolveObserverSettings(db, 'claude-code'))).toBe(before)
})

test('sameService compares providers only, so another model of one provider is the same service', () => {
  expect(sameService({ provider: 'openrouter' }, OPENROUTER)).toBe(true)
  expect(sameService({ provider: 'claude-cli' }, OPENROUTER)).toBe(false)
})

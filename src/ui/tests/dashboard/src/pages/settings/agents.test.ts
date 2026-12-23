import { expect, test } from 'bun:test'
import { type SettingsView, hasWarning } from '../../../../../dashboard/src/pages/settings/warnings'
import { cardLine, hostEntries, MODE_HELP, modeOf, settingsBodyFor } from '../../../../../dashboard/src/pages/settings/agents'
import { carryOnSwitch, formForService, keyFieldShown, localModelFill, modelListEnabled, modelListNote, modelListQuery, namesFrom, serviceOf } from '../../../../../dashboard/src/pages/settings/model-fields'

const form = { provider: 'claude-cli', model: ' haiku ', credentialRef: '', endpoint: '', enabled: true }

test('modeOf derives off from enabled, else the schedule', () => {
  expect(modeOf({ enabled: false, schedule: 'save' })).toBe('off')
  expect(modeOf({ enabled: true })).toBe('default')
  expect(modeOf({ enabled: true, schedule: 'save' })).toBe('save')
})

test('switching to off sends enabled false and leaves the schedule alone', () => {
  expect(settingsBodyFor(form, 'off')).toMatchObject({ enabled: false })
  expect(settingsBodyFor(form, 'off')).not.toHaveProperty('schedule')
})

test('default and save send enabled true with that schedule', () => {
  expect(settingsBodyFor(form, 'save')).toMatchObject({ model: 'haiku', enabled: true, schedule: 'save' })
  expect(settingsBodyFor(form, 'default')).toMatchObject({ enabled: true, schedule: 'default' })
})

test('the save help says when memories arrive, OpenCode included', () => {
  expect(MODE_HELP.save).toContain('about 30 minutes after you stop, for OpenCode')
})

test('a closed card names the mode, the service and the model', () => {
  expect(cardLine({ enabled: true, schedule: 'save', provider: 'claude-cli', model: 'haiku' })).toBe('Save · Claude Code CLI · haiku')
  expect(cardLine({ enabled: true, provider: 'openrouter', model: 'x' })).toBe('Default · OpenRouter · x')
  expect(cardLine({ enabled: false, schedule: 'save', provider: 'claude-cli', model: 'haiku' })).toBe('Capture only, no summaries')
})

const LOCAL = 'http://127.0.0.1:11434/v1'
const plain = { provider: 'claude-cli', model: 'haiku', credentialRef: '', endpoint: '' }

test('serviceOf recognises the presets from the row and nothing else', () => {
  expect(serviceOf({ provider: 'openai-compatible', model: 'qwen2.5:3b', credentialRef: '', endpoint: LOCAL })).toBe('preset:local-ollama')
  expect(serviceOf({ provider: 'openai-compatible', model: 'm', credentialRef: '', endpoint: 'http://localhost:11434/v1' })).toBe('preset:local-ollama')
  expect(serviceOf({ provider: 'openai-compatible', model: 'm', credentialRef: '', endpoint: 'http://[::1]:11434/v1' })).toBe('preset:local-ollama')
  expect(serviceOf({ provider: 'openai-compatible', model: 'm', credentialRef: '', endpoint: 'https://gpu.example.com:11434/v1' })).toBe('openai-compatible')
  expect(serviceOf({ provider: 'openai-compatible', model: 'm', credentialRef: '', endpoint: 'http://127.0.0.1:1234/v1' })).toBe('openai-compatible')
  expect(serviceOf({ provider: 'openai-compatible', model: 'm', credentialRef: '', endpoint: '' })).toBe('openai-compatible')
  expect(serviceOf({ provider: 'openrouter', model: 'google/gemma-4-26b-a4b-it:free', credentialRef: '', endpoint: '' })).toBe('preset:openrouter-free')
  expect(serviceOf({ provider: 'openrouter', model: 'anthropic/claude-haiku', credentialRef: '', endpoint: '' })).toBe('openrouter')
  expect(serviceOf(plain)).toBe('claude-cli')
})

test('choosing Local sets the provider and address and drops the key name', () => {
  const next = formForService({ ...plain, credentialRef: 'x' }, 'preset:local-ollama')
  expect(next).toMatchObject({ provider: 'openai-compatible', endpoint: LOCAL, credentialRef: '', model: 'haiku' })
})

test('choosing OpenRouter free keeps a :free model and clears any other', () => {
  expect(formForService(plain, 'preset:openrouter-free')).toMatchObject({ provider: 'openrouter', credentialRef: '', model: '' })
  expect(formForService({ ...plain, model: 'a/b:free' }, 'preset:openrouter-free').model).toBe('a/b:free')
})

test('a plain provider only changes the provider, and leaves the Ollama address behind', () => {
  expect(formForService(plain, 'codex-cli')).toEqual({ ...plain, provider: 'codex-cli' })
  const fromLocal = formForService({ provider: 'openai-compatible', model: 'm', credentialRef: '', endpoint: LOCAL }, 'openai-compatible')
  expect(fromLocal.endpoint).toBe('')
  expect(serviceOf(fromLocal)).toBe('openai-compatible')
  expect(formForService({ provider: 'openai-compatible', model: 'm', credentialRef: '', endpoint: LOCAL }, 'openrouter').endpoint).toBe('')
  expect(formForService({ ...plain, provider: 'qwen-api', endpoint: 'https://x/v1' }, 'openai-compatible').endpoint).toBe('https://x/v1')
})

test('a closed card uses the preset label', () => {
  expect(cardLine({ enabled: true, schedule: 'save', provider: 'openai-compatible', endpoint: LOCAL, model: 'qwen2.5:3b' })).toBe('Save · Local model (Ollama) · qwen2.5:3b')
  expect(cardLine({ enabled: true, provider: 'openrouter', model: 'g/x:free' })).toBe('Default · OpenRouter free model · g/x:free')
})

test('modelListQuery names the route for a service that has a list', () => {
  expect(modelListQuery('preset:local-ollama')).toBe('/observer/models?preset=local-ollama')
  expect(modelListQuery('preset:openrouter-free')).toBe('/observer/models?preset=openrouter-free')
  expect(modelListQuery('codex-cli')).toBe('/observer/models?provider=codex-cli')
  expect(modelListQuery('openai-compatible')).toBeNull()
  expect(modelListQuery('claude-cli')).toBeNull()
})

test('the Local note says why there is no list', () => {
  const notFound = 'Ollama not found. Install it from ollama.com, then reload this page.'
  expect(modelListNote('preset:local-ollama', { ok: false, errorClass: 'not_found' })).toBe(notFound)
  expect(modelListNote('preset:local-ollama', { ok: false, errorClass: 'bad_answer' })).toBe(notFound)
  expect(modelListNote('preset:local-ollama', { ok: false, errorClass: 'no_chat_models' })).toBe('Ollama has no chat models. Run ollama pull qwen2.5:7b, then reload this page.')
  expect(modelListNote('preset:local-ollama', { ok: true, models: ['a'] })).toBeNull()
  expect(modelListNote('preset:openrouter-free', { ok: false, errorClass: 'unreachable' })).toBeNull()
})

test('a daemon that answers 400 or a route that fails leaves no names and no note', () => {
  expect(namesFrom(undefined)).toEqual([])
  expect(modelListNote('preset:local-ollama', undefined)).toBeNull()
  expect(namesFrom({ ok: false, errorClass: 'not_found' })).toEqual([])
  expect(namesFrom({ ok: true, models: ['a', 'b'] })).toEqual(['a', 'b'])
})

test('Local fills the first model only over an empty or carried-over one', () => {
  const listed = ['qwen2.5:3b', 'llama3.2']
  expect(localModelFill('', null, listed)).toBe('qwen2.5:3b')
  expect(localModelFill('haiku', 'haiku', listed)).toBe('qwen2.5:3b')
  expect(localModelFill('my-typed', 'haiku', listed)).toBeNull()
  expect(localModelFill('llama3.2', null, listed)).toBeNull()
  expect(localModelFill('haiku', 'haiku', ['haiku'])).toBeNull()
  expect(localModelFill('', null, [])).toBeNull()
})

test('choosing plain OpenRouter over a :free model clears the model so the select does not snap back', () => {
  const free = { provider: 'openrouter', model: 'g/x:free', credentialRef: '', endpoint: '' }
  const next = formForService(free, 'openrouter')
  expect(next.model).toBe('')
  expect(serviceOf(next)).toBe('openrouter')
  expect(formForService({ ...free, model: 'anthropic/claude-haiku' }, 'openrouter').model).toBe('anthropic/claude-haiku')
})

test('a model typed for Local is not carried over after a trip away and back', () => {
  const away = carryOnSwitch({ from: 'preset:local-ollama', to: 'claude-cli', model: 'mine', keptFromLocal: null })
  expect(away.carried).toBeNull()
  const back = carryOnSwitch({ from: 'claude-cli', to: 'preset:local-ollama', model: 'mine', keptFromLocal: away.keptFromLocal })
  expect(back.carried).toBeNull()
  expect(localModelFill('mine', back.carried, ['qwen2.5:3b'])).toBeNull()
})

test('a model from another service is carried into Local', () => {
  const into = carryOnSwitch({ from: 'claude-cli', to: 'preset:local-ollama', model: 'haiku', keptFromLocal: null })
  expect(into.carried).toBe('haiku')
  expect(localModelFill('haiku', into.carried, ['qwen2.5:3b'])).toBe('qwen2.5:3b')
  const edited = carryOnSwitch({ from: 'claude-cli', to: 'preset:local-ollama', model: 'sonnet', keptFromLocal: 'mine' })
  expect(edited.carried).toBe('sonnet')
})

test('a preset list is read only once its card is open or its service was changed', () => {
  expect(modelListEnabled('preset:openrouter-free', { open: false, changed: false })).toBe(false)
  expect(modelListEnabled('preset:local-ollama', { open: false, changed: false })).toBe(false)
  expect(modelListEnabled('preset:openrouter-free', { open: true, changed: false })).toBe(true)
  expect(modelListEnabled('preset:openrouter-free', { open: false, changed: true })).toBe(true)
  expect(modelListEnabled('preset:local-ollama', { open: true, changed: false })).toBe(true)
})

test('a service with no list is never read, and a CLI list is not held back by the card', () => {
  expect(modelListEnabled('claude-cli', { open: true, changed: true })).toBe(false)
  expect(modelListEnabled('codex-cli', { open: false, changed: false })).toBe(true)
})

test('Local fills the model install would suggest, not just the first listed', () => {
  expect(localModelFill('', null, ['mistral', 'qwen2.5:3b', 'qwen2.5:7b-instruct'])).toBe('qwen2.5:7b-instruct')
  expect(localModelFill('', null, ['qwen2.5:3b', 'llama3.1:8b'])).toBe('llama3.1:8b')
  expect(localModelFill('', null, ['mistral', 'llama3.2:1b', 'qwen2.5:7b'])).toBe('qwen2.5:7b')
  expect(localModelFill('', null, ['mistral', 'qwen2.5:3b-instruct', 'llama3.2:3b'])).toBe('qwen2.5:3b-instruct')
  expect(localModelFill('', null, ['mistral', 'llama3.2:1b'])).toBe('llama3.2:1b')
  expect(localModelFill('', null, ['mistral', 'phi3'])).toBe('mistral')
  expect(localModelFill('phi3', null, ['mistral', 'phi3'])).toBeNull()
})

test('the key name field is hidden for Local, which saves no key', () => {
  expect(keyFieldShown('preset:local-ollama', 'openai-compatible')).toBe(false)
  expect(keyFieldShown('openai-compatible', 'openai-compatible')).toBe(true)
  expect(keyFieldShown('preset:openrouter-free', 'openrouter')).toBe(true)
  expect(keyFieldShown('claude-cli', 'claude-cli')).toBe(false)
})

test('a closed card ends with the fallback it has', () => {
  const row = { enabled: true, provider: 'claude-cli', model: 'haiku', fallback: { provider: 'openai-compatible', model: 'qwen2.5:7b', credentialRef: null, endpoint: LOCAL } }
  expect(cardLine(row)).toBe('Default · Claude Code CLI · haiku · falls back to Local model (Ollama) · qwen2.5:7b')
  expect(cardLine({ ...row, enabled: false })).toBe('Capture only, no summaries')
  // Session text can go there, so a main model on this machine names it too.
  const free = { provider: 'openrouter', model: 'g/x:free', credentialRef: null }
  expect(cardLine({ enabled: true, provider: 'openai-compatible', model: 'qwen2.5:7b', endpoint: LOCAL, fallback: free })).toBe('Default · Local model (Ollama) · qwen2.5:7b · falls back to OpenRouter free model · g/x:free')
})

const view = (change: Partial<SettingsView>): SettingsView => ({ rows: [], effective: [], ...change })
const inUse = { host: 'codex', main: 'claude-cli', fallback: 'openrouter/x', retryAt: 1, line: 'claude-cli is out of usage' }

test('a usage limit is no warning for an agent on its fallback, and still one for the others', () => {
  const limited = view({ backoff: [{ provider: 'claude-cli', errorClass: 'rate_limited', line: '' }], fallbacks: [inUse] })
  expect(hasWarning(limited, 'codex', 'claude-cli')).toBe(false)
  expect(hasWarning(limited, 'cursor', 'claude-cli')).toBe(true)
  // An older hub sends no list.
  expect(hasWarning({ ...limited, fallbacks: undefined }, 'codex', 'claude-cli')).toBe(true)
})

test('any other failure warns, fallback or not', () => {
  const expired = view({ backoff: [{ provider: 'claude-cli', errorClass: 'auth_expired', line: '' }], fallbacks: [inUse] })
  expect(hasWarning(expired, 'codex', 'claude-cli')).toBe(true)
})

test('the default card follows the agents that use the default', () => {
  const settings = { provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true }
  const limited = view({ backoff: [{ provider: 'claude-cli', errorClass: 'rate_limited', line: '' }], fallbacks: [inUse] })
  expect(hasWarning({ ...limited, effective: [{ host: 'codex', settings: { ...settings, source: 'default-row' } }] }, '*', 'claude-cli')).toBe(false)
  expect(hasWarning({ ...limited, effective: [{ host: 'codex', settings: { ...settings, source: 'host' } }] }, '*', 'claude-cli')).toBe(true)
})

test('the default card takes the problem of its unusable fallback from an agent that uses it', () => {
  const star = { host: '*', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true }
  const problem = 'fallback: unknown observer provider in observer_settings (default-row)'
  const entries = hostEntries({
    rows: [{ ...star, fallback: { provider: 'gone', model: 'm', credentialRef: null } }],
    effective: [{ host: 'codex', settings: { ...star, source: 'default-row', fallbackProblem: problem } }],
  })
  const choice = entries.find((entry) => entry.host === '*')?.choice
  expect(choice?.fallbackProblem).toBe(problem)
  expect(choice?.fallback).toBeUndefined()
})

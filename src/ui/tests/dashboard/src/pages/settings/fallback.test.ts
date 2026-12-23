import { expect, test } from 'bun:test'
import { type FallbackDraft, type SavedWith, draftAfterMain, fallbackAfterMain, fallbackShown, fallbackToSend } from '../../../../../dashboard/src/pages/settings/fallback'

const LOCAL = 'http://127.0.0.1:11434/v1'
const main = { provider: 'claude-cli', model: 'haiku', credentialRef: '', endpoint: '' }
const local = { provider: 'openai-compatible', model: ' qwen2.5:7b ', credentialRef: '', endpoint: LOCAL }
const localBody = { provider: 'openai-compatible', model: 'qwen2.5:7b', credentialRef: null, endpoint: LOCAL }
const free = { provider: 'openrouter', model: 'g/x:free', credentialRef: 'mine', endpoint: '' }
const freeBody = { provider: 'openrouter', model: 'g/x:free', credentialRef: 'mine' }

test('the section shows unless the agent is off, or runs on this machine with no fallback', () => {
  expect(fallbackShown(main, 'default')).toBe(true)
  expect(fallbackShown(main, 'save')).toBe(true)
  expect(fallbackShown(main, 'off')).toBe(false)
  expect(fallbackShown(main, 'off', true)).toBe(false)
  for (const endpoint of [LOCAL, 'http://localhost:1234/v1', 'http://[::1]:8080/v1', 'http://127.9.9.9/v1']) {
    expect(fallbackShown({ ...local, endpoint }, 'default')).toBe(false)
    // The daemon still uses a saved one: a proxy on this machine can report a usage limit.
    expect(fallbackShown({ ...local, endpoint }, 'default', true)).toBe(true)
  }
  expect(fallbackShown({ ...local, endpoint: 'https://gpu.example.com/v1' }, 'default')).toBe(true)
  expect(fallbackShown({ ...local, endpoint: '' }, 'default')).toBe(true)
  expect(fallbackShown({ ...main, provider: 'goose-cli', model: 'ollama/qwen2.5:7b' }, 'default')).toBe(false)
  expect(fallbackShown({ ...main, provider: 'goose-cli', model: 'ollama/qwen2.5:7b' }, 'default', true)).toBe(true)
  expect(fallbackShown({ ...main, provider: 'goose-cli', model: 'openai/x' }, 'default')).toBe(true)
  // Only the main model's own server counts: Qwen is a hosted service.
  expect(fallbackShown({ ...main, provider: 'qwen-api', endpoint: LOCAL }, 'default')).toBe(true)
})

test('a main model on the fallback\'s service clears the fallback, and any other keeps it', () => {
  expect(fallbackAfterMain(local, 'openai-compatible')).toEqual({ fallback: null, dropped: true })
  expect(fallbackAfterMain(local, 'openrouter')).toEqual({ fallback: local, dropped: false })
  expect(fallbackAfterMain(null, 'openrouter')).toEqual({ fallback: null, dropped: false })
})

const untouched: FallbackDraft = { form: null, touched: false, dropped: false }
const picked = (form: FallbackDraft['form']): FallbackDraft => ({ form, touched: true, dropped: false })
const saved: SavedWith = { main, stored: null, shown: true }

test('a fallback the person did not change is left out, whatever the form holds', () => {
  expect(fallbackToSend(untouched, saved)).toEqual({ body: {}, leftOut: false })
  expect(fallbackToSend({ ...untouched, form: free }, { ...saved, stored: 'openrouter' })).toEqual({ body: {}, leftOut: false })
})

test('a changed or dropped fallback is sent, or null for waiting', () => {
  expect(fallbackToSend(picked(null), saved)).toEqual({ body: { fallback: null }, leftOut: false })
  expect(fallbackToSend(picked(free), saved)).toEqual({ body: { fallback: freeBody }, leftOut: false })
  expect(fallbackToSend({ ...untouched, dropped: true }, saved)).toEqual({ body: { fallback: null }, leftOut: false })
})

test('a change made before the section was hidden, as for Off, is saved too', () => {
  expect(fallbackToSend(picked(local), { ...saved, shown: false })).toEqual({ body: { fallback: localBody }, leftOut: false })
  expect(fallbackToSend(picked(null), { ...saved, shown: false })).toEqual({ body: { fallback: null }, leftOut: false })
})

test('an unfinished fallback the page no longer shows does not block saving, and is reported left out', () => {
  const hidden = { ...saved, main: local, shown: false }
  const noAddress = { provider: 'qwen-api', model: 'qwen3.8-flash', credentialRef: '', endpoint: ' ' }
  expect(fallbackToSend(picked({ ...free, model: '' }), hidden)).toEqual({ body: {}, leftOut: true })
  expect(fallbackToSend(picked(noAddress), hidden)).toEqual({ body: {}, leftOut: true })
  // The stored one cannot stay next to a main model on its service.
  expect(fallbackToSend(picked(noAddress), { ...hidden, stored: 'openai-compatible' })).toEqual({ body: { fallback: null }, leftOut: true })
  // On the page, the daemon's answer says what is missing.
  expect(fallbackToSend(picked(noAddress), saved).body).toHaveProperty('fallback')
})

test('moving the main service through the fallback\'s and on brings the fallback back', () => {
  const start: FallbackDraft = { form: free, touched: false, dropped: false }
  const dropped = draftAfterMain(start, free, 'openrouter')
  expect(dropped).toMatchObject({ form: null, dropped: true })
  expect(draftAfterMain(dropped, free, 'claude-cli')).toEqual(start)
  // Still on that service: still dropped.
  expect(draftAfterMain(dropped, free, 'openrouter')).toMatchObject({ form: null, dropped: true })
  const edited = draftAfterMain(picked(local), free, 'openai-compatible')
  expect(draftAfterMain(edited, free, 'openai-api')).toEqual(picked(local))
})

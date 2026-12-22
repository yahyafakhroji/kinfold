import { expect, test } from 'bun:test'
import { type FallbackDraft, type SavedWith, fallbackAfterMain, fallbackBody, fallbackFields, fallbackShown } from '../../../../../dashboard/src/pages/settings/fallback'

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
  // Only the main model's own server counts: Qwen is a hosted service.
  expect(fallbackShown({ ...main, provider: 'qwen-api', endpoint: LOCAL }, 'default')).toBe(true)
})

test('a main model on the fallback\'s service clears the fallback, and any other keeps it', () => {
  expect(fallbackAfterMain(local, 'openai-compatible')).toEqual({ fallback: null, dropped: true })
  expect(fallbackAfterMain(local, 'openrouter')).toEqual({ fallback: local, dropped: false })
  expect(fallbackAfterMain(null, 'openrouter')).toEqual({ fallback: null, dropped: false })
})

test('the body names the fallback, or null for waiting', () => {
  expect(fallbackBody(local, 'default')).toEqual({ fallback: localBody })
  expect(fallbackBody(free, 'save')).toEqual({ fallback: freeBody })
  expect(fallbackBody(null, 'default')).toEqual({ fallback: null })
})

test('Off leaves the saved fallback alone, unless the main change dropped it', () => {
  expect(fallbackBody(local, 'off')).toEqual({})
  expect(fallbackBody(null, 'off')).toEqual({})
  expect(fallbackBody(null, 'off', true)).toEqual({ fallback: null })
  expect(fallbackBody(free, 'off', true)).toEqual({ fallback: freeBody })
})

const untouched: FallbackDraft = { form: null, touched: false, dropped: false }
const saved: SavedWith = { main, mode: 'default', stored: null, inherited: null, shown: true }

test('a fallback the person did not change is left out, whatever the form holds', () => {
  expect(fallbackFields(untouched, saved)).toEqual({})
  expect(fallbackFields({ ...untouched, form: free }, { ...saved, stored: 'openrouter' })).toEqual({})
  expect(fallbackFields({ ...untouched, touched: true }, saved)).toEqual({ fallback: null })
  expect(fallbackFields({ form: free, touched: true, dropped: false }, saved)).toEqual({ fallback: freeBody })
  expect(fallbackFields({ ...untouched, dropped: true }, saved)).toEqual({ fallback: null })
})

test('an agent with no row of its own copies the fallback it inherits, Off included', () => {
  const inheriting = { ...saved, stored: 'openrouter', inherited: free }
  expect(fallbackFields({ ...untouched, form: free }, inheriting)).toEqual({ fallback: freeBody })
  expect(fallbackFields({ ...untouched, form: free }, { ...inheriting, mode: 'off', shown: false })).toEqual({ fallback: freeBody })
  expect(fallbackFields({ ...untouched, dropped: true }, { ...inheriting, mode: 'off', shown: false })).toEqual({ fallback: null })
  expect(fallbackFields({ ...untouched, touched: true }, inheriting)).toEqual({ fallback: null })
})

test('Off never keeps a stored fallback on the new main model\'s service', () => {
  const onOpenRouter: SavedWith = { ...saved, main: { ...free, model: 'a/b' }, mode: 'off', stored: 'openrouter', shown: false }
  expect(fallbackFields({ ...untouched, dropped: true }, onOpenRouter)).toEqual({ fallback: null })
  // The fallback was changed first, so the main change dropped nothing the page showed.
  expect(fallbackFields({ form: local, touched: true, dropped: false }, onOpenRouter)).toEqual({ fallback: localBody })
  expect(fallbackFields({ form: local, touched: true, dropped: false }, { ...onOpenRouter, main })).toEqual({})
})

test('an unfinished fallback the page no longer shows does not block saving', () => {
  const hidden = { ...saved, main: local, shown: false }
  const draft = (form: typeof free): FallbackDraft => ({ form, touched: true, dropped: false })
  const noAddress = { provider: 'qwen-api', model: 'qwen3.8-flash', credentialRef: '', endpoint: ' ' }
  expect(fallbackFields(draft({ ...free, model: '' }), hidden)).toEqual({})
  expect(fallbackFields(draft(noAddress), hidden)).toEqual({})
  expect(fallbackFields(draft(noAddress), { ...hidden, stored: 'openrouter', inherited: free })).toEqual({ fallback: freeBody })
  expect(fallbackFields(draft(free), hidden)).toEqual({ fallback: freeBody })
  // On the page, the daemon's answer says what is missing.
  expect(fallbackFields(draft(noAddress), saved)).toHaveProperty('fallback')
})

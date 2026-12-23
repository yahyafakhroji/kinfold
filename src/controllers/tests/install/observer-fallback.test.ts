import { afterEach, expect, test } from 'bun:test'
import { INSTALL_PROFILES } from '../../../plugins/agents/install-profiles'
import { CLAUDE_TOKEN_REF, SAME_SERVICE_FALLBACK } from '../../../resources/observer/settings'
import { type ObserverFallback, ObserverError, type ObserverSettings } from '../../../resources/observer/types'
import type { ObserverSettingsInput } from '../../../resources/store/observer-settings-store'
import { type ChoiceOptions, ChoiceError, LOCAL_ENDPOINT, type ObserverChoice, chooseObservers, newCredentialSession, settingsInputFor } from '../../install/observer-choice'
import { type AskFallback, fallbackText, wantsFallback, withFallback } from '../../install/observer-fallback'
import { type FakeWorld, createWorld, recordingKeyStore } from './test-support'

let world: FakeWorld | null = null
afterEach(async () => {
  await world?.cleanup()
  world = null
})

const HOST = 'claude-code'
const MAIN: ObserverSettingsInput = { host: HOST, provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, schedule: 'default' }
const FREE: ObserverFallback = { provider: 'openrouter', model: 'a/b:free', credentialRef: 'openrouter' }
const LOCAL: ObserverFallback = { provider: 'openai-compatible', model: 'qwen2.5:3b', credentialRef: null, endpoint: LOCAL_ENDPOINT }
const ANTHROPIC: ObserverFallback = { provider: 'anthropic-api', model: 'claude-haiku-5-5', credentialRef: 'anthropic' }

const options: ChoiceOptions = {
  yes: false, dryRun: false, skipCheck: false, replaceCredential: false, credentialStdin: false, flags: [],
  missingClis: async () => new Map(), agentName: (host) => INSTALL_PROFILES[host].name,
}
const yes: ChoiceOptions = { ...options, yes: true }
const savedAs = (input: ObserverSettingsInput): ChoiceOptions['saved'] => new Map([[HOST, input]])
const flagged = (fallback: ObserverFallback | null): ChoiceOptions['fallbacks'] => [{ host: HOST, fallback }]

function make(parts: Parameters<typeof createWorld>[0] = {}): FakeWorld {
  world = createWorld({ keychainRefs: ['openrouter'], ...parts })
  return world
}

function recordingAsk(w: FakeWorld): string[] {
  const asked: string[] = []
  const ask = w.env.io.ask
  w.env.io.ask = async (question) => (asked.push(question), ask(question))
  return asked
}

const fallbackQuestions = (asked: readonly string[]): string[] => asked.filter((question) => question.startsWith('When '))
const checked = (w: FakeWorld): string[] => w.checks.map((settings: ObserverSettings) => settings.provider)
const failing = (provider: string) => (settings: ObserverSettings) => ({
  run: async () => {
    if (settings.provider === provider) throw new ObserverError('http_error', 'x')
    return { text: 'OK', model: 'm' }
  },
})

async function choose(w: FakeWorld, given: ChoiceOptions): Promise<ObserverChoice> {
  const [choice] = await chooseObservers(w.env, [HOST], given)
  return choice!
}

// ---- --yes and the flag ---------------------------------------------------------

test('--yes keeps a saved fallback untested, and a new agent gets none', async () => {
  const w = make()
  const kept = await choose(w, { ...yes, saved: savedAs({ ...MAIN, fallback: FREE }) })
  expect(kept).toMatchObject({ origin: 'saved', check: 'unchanged', input: { fallback: FREE } })
  expect(w.checks).toEqual([])
  expect((await choose(w, yes)).input.fallback).toBeNull()
})

test('a fallback flag beside a saved main model that is out of usage tests only the fallback', async () => {
  const w = make({ runner: failing('claude-cli') })
  const choice = await choose(w, { ...yes, saved: savedAs(MAIN), fallbacks: flagged(FREE) })
  expect(checked(w)).toEqual(['openrouter'])
  expect(choice).toMatchObject({ origin: 'saved', input: { ...MAIN, fallback: FREE } })
})

test('--observer-fallback <host>=none removes the saved fallback', async () => {
  const w = make()
  expect((await choose(w, { ...yes, saved: savedAs({ ...MAIN, fallback: FREE }), fallbacks: flagged(null) })).input.fallback).toBeNull()
  expect(w.out).toEqual([])
})

test('a flagged fallback that fails its check ends the run under --yes, and asks again in a terminal', async () => {
  const w = make({ runner: failing('openrouter') })
  await expect(choose(w, { ...yes, saved: savedAs(MAIN), fallbacks: flagged(FREE) })).rejects.toThrow(new ChoiceError('fallback check for claude-code failed: http_error'))
  await w.cleanup()

  const t = make({ runner: failing('openrouter'), interactive: true, answers: ['wait'] })
  const asked = recordingAsk(t)
  const choice = await choose(t, { ...options, flags: [{ host: HOST, provider: 'claude-cli', model: 'haiku' }], fallbacks: flagged(FREE) })
  expect(asked).toHaveLength(1)
  expect(fallbackQuestions(asked)).toHaveLength(1)
  expect(choice.input.fallback).toBeNull()
  // The main model was tested once: a failed fallback does not ask about it again.
  expect(checked(t)).toEqual(['claude-cli', 'openrouter'])
})

test('Off with a fallback flag saves it untested and asks for no key', async () => {
  const w = make({ keychainRefs: [] })
  const choice = await choose(w, { ...yes, saved: savedAs(MAIN), modes: [{ host: HOST, mode: 'off' }], fallbacks: flagged(ANTHROPIC) })
  expect(choice).toMatchObject({ input: { enabled: false, fallback: ANTHROPIC }, credential: null, fallbackCredential: null })
  expect(w.checks).toEqual([])
})

test('Off keeps the saved fallback', async () => {
  const w = make({ keychainRefs: [] })
  const choice = await choose(w, { ...yes, saved: savedAs({ ...MAIN, fallback: ANTHROPIC }), modes: [{ host: HOST, mode: 'off' }] })
  expect(choice.input).toMatchObject({ enabled: false, fallback: ANTHROPIC })
})

test('a flagged fallback on the saved main model\'s service is refused', async () => {
  const w = make()
  await expect(choose(w, { ...yes, saved: savedAs(MAIN), fallbacks: flagged({ provider: 'claude-cli', model: 'sonnet', credentialRef: null }) })).rejects.toThrow(new ChoiceError(SAME_SERVICE_FALLBACK))
  expect(w.checks).toEqual([])
})

test('a main model moved to the saved fallback\'s service drops the fallback and says so', async () => {
  const w = make()
  const choice = await choose(w, { ...yes, saved: savedAs({ ...MAIN, fallback: FREE }), flags: [{ host: HOST, provider: 'openrouter', model: 'openrouter/auto' }] })
  expect(choice.input).toMatchObject({ provider: 'openrouter', fallback: null })
  expect(w.out).toContain('fallback for claude-code removed: it uses the same service as the new model')
})

// ---- keys -----------------------------------------------------------------------

test('a main model and a fallback that each need a new key keep both', async () => {
  const w = make({ keychainRefs: [], interactive: true, answers: ['', 'openrouter:x/y', 'anthropic-api:claude-haiku-5-5'], secrets: ['main-key', 'fallback-key'] })
  const choice = await choose(w, options)
  expect(choice.credential).toEqual({ ref: 'openrouter', value: 'main-key' })
  expect(choice.fallbackCredential).toEqual({ ref: 'anthropic', value: 'fallback-key' })
  expect(choice.credentialNote).toContain('new key for anthropic will be stored')
  expect(checked(w)).toEqual(['openrouter', 'anthropic-api'])
})

test('a fallback whose key is missing ends a --yes run, as a main model does', async () => {
  const w = make({ keychainRefs: [] })
  await expect(choose(w, { ...yes, saved: savedAs(MAIN), fallbacks: flagged(ANTHROPIC) })).rejects.toThrow(/the anthropic key is not in the .* and --yes asks nothing; pass --credential-stdin/)
})

test('--observer-token-stdin is accepted when only the fallback uses claude-cli', async () => {
  const w = make({ stdin: 'sk-ant-oat01-FAKE\n' })
  const main = { ...settingsInputFor(HOST, 'openrouter', 'openrouter/auto'), schedule: 'default' as const }
  const claude: ObserverFallback = { provider: 'claude-cli', model: 'haiku', credentialRef: null }
  const choice = await choose(w, { ...yes, observerTokenStdin: true, saved: savedAs(main), fallbacks: flagged(claude) })
  expect(choice.credential).toBeNull()
  expect(choice.fallbackCredential).toEqual({ ref: CLAUDE_TOKEN_REF, value: 'sk-ant-oat01-FAKE' })
})

const KEY_MISSING = 'fallback for claude-code: anthropic key missing; it cannot run until you add one'
const OPENROUTER_MAIN: ObserverSettingsInput = { ...settingsInputFor(HOST, 'openrouter', 'openrouter/auto'), schedule: 'default' }

test('--yes keeps a saved fallback whose key is missing, and says so once', async () => {
  const w = make({ keychainRefs: [] })
  const choice = await choose(w, { ...yes, saved: savedAs({ ...MAIN, fallback: ANTHROPIC }) })
  expect(choice).toMatchObject({ input: { fallback: ANTHROPIC }, fallbackCredential: null })
  expect(w.out).toEqual([KEY_MISSING])
})

test('--replace-credential --credential-stdin rotates the main key and leaves a saved fallback\'s key alone', async () => {
  const w = make({ keychainRefs: ['openrouter', 'anthropic'], stdin: 'new-main-key\n' })
  const choice = await choose(w, { ...yes, replaceCredential: true, credentialStdin: true, saved: savedAs({ ...OPENROUTER_MAIN, fallback: ANTHROPIC }) })
  expect(choice).toMatchObject({ credential: { ref: 'openrouter', value: 'new-main-key' }, input: { fallback: ANTHROPIC }, fallbackCredential: null })
  expect(w.out).toEqual([])
})

test('a key piped for a main model that has one is not read, with or without a saved fallback that lacks its own', async () => {
  for (const fallback of [undefined, ANTHROPIC]) {
    const w = make({ keychainRefs: ['openrouter'] })
    let reads = 0
    w.env.io.readStdin = async () => (reads += 1, 'piped-key')
    const row = fallback === undefined ? MAIN : { ...MAIN, fallback }
    const choice = await choose(w, { ...options, credentialStdin: true, saved: savedAs(row), flags: [{ host: HOST, provider: 'openrouter', model: 'x' }] })
    expect(choice).toMatchObject({ credential: null, fallbackCredential: null, input: { fallback: fallback ?? null } })
    expect(reads).toBe(0)
    await w.cleanup()
  }
})

test('a key store that cannot be asked does not stop a saved fallback from being kept', async () => {
  const w = make()
  w.env.keyStore = { ...recordingKeyStore(), exists: () => { throw new Error('locked') } }
  expect((await choose(w, { ...yes, saved: savedAs({ ...MAIN, provider: 'codex-cli', fallback: ANTHROPIC }) })).input.fallback).toEqual(ANTHROPIC)
})

test('--observer-token-stdin gives a saved claude-cli fallback its token, untested like any kept choice', async () => {
  const w = make({ stdin: 'sk-ant-oat01-FAKE' })
  const claude: ObserverFallback = { provider: 'claude-cli', model: 'haiku', credentialRef: null }
  const choice = await choose(w, { ...yes, observerTokenStdin: true, saved: savedAs({ ...OPENROUTER_MAIN, fallback: claude }) })
  expect(choice).toMatchObject({ credential: null, input: { fallback: claude }, fallbackCredential: { ref: CLAUDE_TOKEN_REF, value: 'sk-ant-oat01-FAKE' } })
  expect(choice.credentialNote).toContain('long-lived token for claude-cli will be stored')
  expect(w.checks).toEqual([])
})

test('--observer-token-stdin is still refused when no agent that is on uses claude-cli', async () => {
  const w = make({ stdin: 'sk-ant-oat01-FAKE' })
  const claude: ObserverFallback = { provider: 'claude-cli', model: 'haiku', credentialRef: null }
  for (const saved of [OPENROUTER_MAIN, { ...OPENROUTER_MAIN, enabled: false, fallback: claude }]) {
    await expect(choose(w, { ...yes, observerTokenStdin: true, saved: savedAs(saved) })).rejects.toThrow('--observer-token-stdin is for the claude-cli observer, and no agent here uses it')
  }
})

const KEY_NOT_READ = 'the key on stdin was not used: no choice in this run asked for one. To store it for a saved fallback, name that fallback with --observer-fallback'

test('a key piped while only a saved fallback could use it is said to be unused', async () => {
  const w = make({ keychainRefs: [], stdin: 'piped-key' })
  await choose(w, { ...yes, credentialStdin: true, replaceCredential: true, saved: savedAs({ ...MAIN, fallback: ANTHROPIC }) })
  expect(w.out).toEqual([KEY_MISSING, KEY_NOT_READ])
  w.out.length = 0
  await choose(w, { ...yes, credentialStdin: true, saved: savedAs({ ...MAIN, fallback: LOCAL }) })
  expect(w.out).toEqual([])
})

// ---- saved settings that could not be read ------------------------------------------

test('a saved fallback that could not be read is left as stored, with a line saying so', async () => {
  const w = make()
  const flags = [{ host: HOST, provider: 'claude-cli', model: 'sonnet' }] as const
  const unread = { fallbackUnread: () => true }
  expect((await choose(w, { ...yes, ...unread, flags })).input).not.toHaveProperty('fallback')
  expect(w.out).toEqual(['fallback for claude-code: the saved one could not be read; if there is one, it is kept'])
  // A flag still decides.
  expect((await choose(w, { ...yes, ...unread, flags, fallbacks: flagged(null) })).input.fallback).toBeNull()
  expect((await choose(w, { ...yes, ...unread, flags, fallbacks: flagged(FREE) })).input.fallback).toEqual(FREE)
})

test('a new fallback reports its own check, a kept one none', async () => {
  const w = make()
  expect((await choose(w, { ...yes, saved: savedAs(MAIN), fallbacks: flagged(FREE) })).fallbackCheck).toBe('ok')
  expect((await choose(w, { ...yes, skipCheck: true, saved: savedAs(MAIN), fallbacks: flagged(FREE) })).fallbackCheck).toBe('skipped')
  expect((await choose(w, { ...yes, saved: savedAs({ ...MAIN, fallback: FREE }) })).fallbackCheck).toBeUndefined()
})

// ---- the plain question ---------------------------------------------------------

test('the plain question follows the main model; Enter waits', async () => {
  const w = make({ interactive: true, answers: ['', '', ''] })
  const asked = recordingAsk(w)
  expect((await choose(w, options)).input.fallback).toBeNull()
  expect(asked).toHaveLength(3)
  expect(asked[2]).toBe('When claude-cli/haiku is out of usage, Claude Code: wait, local, openrouter-free or provider:model (Enter for wait) > ')
})

test('Enter keeps the saved fallback untested, and wait removes it', async () => {
  const saved = savedAs({ ...MAIN, fallback: FREE })
  const w = make({ interactive: true, answers: ['', '', ''] })
  const asked = recordingAsk(w)
  expect((await choose(w, { ...options, saved })).input.fallback).toEqual(FREE)
  expect(asked[2]).toContain('(Enter for OpenRouter free model · a/b:free) > ')
  expect(checked(w)).toEqual(['claude-cli'])
  await w.cleanup()
  expect((await choose(make({ interactive: true, answers: ['', '', 'wait'] }), { ...options, saved })).input.fallback).toBeNull()
})

test('each named answer gives its fallback', async () => {
  const cases: [string[], ObserverFallback][] = [
    [['local', ''], LOCAL],
    [['local:qwen2.5:3b'], LOCAL],
    [['openrouter-free', 'a/b:free'], FREE],
    [['openrouter-free:a/b:free'], FREE],
    [['anthropic-api:claude-haiku-5-5'], ANTHROPIC],
    [['openai-compatible:m', 'https://h.example.com/v1'], { provider: 'openai-compatible', model: 'm', credentialRef: 'openai-compatible', endpoint: 'https://h.example.com/v1' }],
  ]
  for (const [answers, expected] of cases) {
    const w = make({ interactive: true, answers: ['', '', ...answers], keychainRefs: ['openrouter', 'anthropic', 'openai-compatible'] })
    w.env.fetch = async (url) => {
      if (url.endsWith('/api/tags')) return Response.json({ models: [{ name: 'qwen2.5:3b' }] })
      throw new Error('offline')
    }
    expect((await choose(w, { ...options, skipCheck: true })).input.fallback).toEqual(expected)
    await w.cleanup()
  }
})

test('a bare local suggests the saved local fallback\'s model', async () => {
  const w = make({ interactive: true, answers: ['', '', 'local', ''] })
  w.env.fetch = async () => Response.json({ models: [{ name: 'qwen2.5:3b' }, { name: 'mistral:7b' }] })
  const choice = await choose(w, { ...options, saved: savedAs({ ...MAIN, fallback: { ...LOCAL, model: 'mistral:7b' } }) })
  expect(choice.input.fallback).toMatchObject({ model: 'mistral:7b' })
})

test('an answer that cannot be used says why and asks again', async () => {
  const w = make({ interactive: true, answers: ['', '', 'claude-cli:sonnet', 'nonsense', 'openrouter-free:paid/x', 'codex-cli:m', 'wait'] })
  const asked = recordingAsk(w)
  const missingClis = async () => new Map([['codex-cli', 'codex not installed']] as const)
  expect((await choose(w, { ...options, missingClis })).input.fallback).toBeNull()
  expect(fallbackQuestions(asked)).toHaveLength(5)
  expect(w.out).toContain(SAME_SERVICE_FALLBACK)
  expect(w.out).toContain('a free OpenRouter model id ends in :free')
  expect(w.out).toContain('codex-cli cannot be picked: codex not installed')
  expect(w.out.some((line) => line.startsWith('"wait", "local", "openrouter-free" or "provider:model" expected'))).toBe(true)
})

test('a fallback that fails its check in the plain prompt asks only for another fallback', async () => {
  const w = make({ interactive: true, answers: ['', '', 'openrouter:x/y', 'wait'], runner: failing('openrouter') })
  const asked = recordingAsk(w)
  expect((await choose(w, options)).input.fallback).toBeNull()
  expect(asked).toHaveLength(4)
  expect(fallbackQuestions(asked)).toHaveLength(2)
})

test('the question is not asked for a loopback main model, for Off, or when --observer answered the agent', async () => {
  const ask = async (answers: string[], given: Partial<ChoiceOptions> = {}): Promise<string[]> => {
    const w = make({ interactive: true, answers })
    const asked = recordingAsk(w)
    await choose(w, { ...options, skipCheck: true, ...given })
    await w.cleanup()
    return fallbackQuestions(asked)
  }
  expect(await ask(['', 'local:qwen2.5:3b'])).toEqual([])
  expect(await ask(['off'])).toEqual([])
  expect(await ask([], { flags: [{ host: HOST, provider: 'claude-cli', model: 'haiku' }] })).toEqual([])
  expect(await ask(['', ''], { fallbacks: flagged(null) })).toEqual([])
})

// ---- withFallback on its own, as the wizard uses it --------------------------------

test('withFallback refuses a same-service answer from any asker and asks it again', async () => {
  const w = make()
  const answers: ObserverFallback[] = [{ provider: 'claude-cli', model: 'sonnet', credentialRef: null }, FREE]
  const seen: (ObserverFallback | null)[] = []
  const ask: AskFallback = async (_choice, saved) => (seen.push(saved), { fallback: answers.shift() ?? null, origin: 'prompt' })
  const main: ObserverChoice = { input: MAIN, origin: 'prompt', credential: null, credentialNote: 'no key needed', check: 'ok' }
  const choice = await withFallback(w.env, main, { ...options, saved: savedAs({ ...MAIN, fallback: LOCAL }) }, newCredentialSession(), ask)
  expect(choice.input.fallback).toEqual(FREE)
  expect(seen).toEqual([LOCAL, LOCAL])
  expect(w.out).toContain(SAME_SERVICE_FALLBACK)
})

test('wantsFallback is false for Off and for a model on this machine only', () => {
  expect(wantsFallback(MAIN)).toBe(true)
  expect(wantsFallback({ ...MAIN, enabled: false })).toBe(false)
  expect(wantsFallback(settingsInputFor(HOST, 'openai-compatible', 'm', LOCAL_ENDPOINT))).toBe(false)
  expect(wantsFallback(settingsInputFor(HOST, 'openai-compatible', 'm', 'https://h.example.com/v1'))).toBe(true)
  expect(wantsFallback(settingsInputFor(HOST, 'goose-cli', 'ollama/qwen2.5:7b'))).toBe(false)
  expect(wantsFallback(settingsInputFor(HOST, 'goose-cli', 'anthropic/claude-haiku-5-5'))).toBe(true)
})

test('fallbackText names the fallback, and is empty without one or while the agent is off', () => {
  expect(fallbackText({ ...MAIN, fallback: LOCAL })).toBe('; falls back to Local model (Ollama) · qwen2.5:3b')
  expect(fallbackText({ ...MAIN, fallback: null })).toBe('')
  expect(fallbackText(MAIN)).toBe('')
  expect(fallbackText({ ...MAIN, enabled: false, fallback: LOCAL })).toBe('')
})

test('the plain question offers Enter to keep a saved fallback that could not be read, and wait removes it', async () => {
  const w = make({ interactive: true, answers: ['', '', '', '', '', 'wait'] })
  const asked = recordingAsk(w)
  const unread: ChoiceOptions = { ...options, saved: savedAs(MAIN), fallbackUnread: () => true }
  expect((await choose(w, unread)).input).not.toHaveProperty('fallback')
  expect(fallbackQuestions(asked)).toEqual(['When claude-cli/haiku is out of usage, Claude Code: wait, local, openrouter-free or provider:model (Enter to keep the saved one, if there is one) > '])
  expect((await choose(w, unread)).input.fallback).toBeNull()
})

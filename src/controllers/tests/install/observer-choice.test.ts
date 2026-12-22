import { expect, test } from 'bun:test'
import { LOCAL_ENDPOINT, defaultEndpoint, modelProblem, parseProviderModel, settingsInputFor } from '../../install/observer-choice'


test('settingsInputFor gives a CLI-login provider no credential ref', () => {
  expect(settingsInputFor('codex', 'codex-cli', 'gpt-x').credentialRef).toBeNull()
  expect(settingsInputFor('codex', 'openrouter', 'm').credentialRef).toBe('openrouter')
})

test('parseProviderModel keeps the slash in the model and splits only on the first colon', () => {
  expect(parseProviderModel('opencode-cli:anthropic/claude-x')).toEqual({ provider: 'opencode-cli', model: 'anthropic/claude-x' })
})

import { afterEach } from 'bun:test'
import type { CliObserverRunner } from '../../../resources/observer/runners/cli-core'
import { ObserverError } from '../../../resources/observer/types'
import { CLAUDE_TOKEN_REF } from '../../../resources/observer/settings'
import { parseArgs, parseObserverFlag } from '../../install/args'
import { NO_TOOLS_OFF } from '../../../plugins/agents/profile'
import { UNPROVEN_CLI_PROVIDERS } from '../../../resources/observer/types'
import { INSTALL_PROFILES } from '../../../plugins/agents/install-profiles'
import { ChoiceError, chooseObservers, describeInput, runCheck, selfObserverNote, withMode, withObserverEndpoint } from '../../install/observer-choice'
import { type FakeWorld, createWorld } from './test-support'

let world: FakeWorld | null = null
afterEach(async () => {
  await world?.cleanup()
  world = null
})

const noCredentials = { get: () => null }
const options = { yes: false, dryRun: false, skipCheck: false, replaceCredential: false, credentialStdin: false, flags: [] } as const
const agentName = (host: keyof typeof INSTALL_PROFILES): string => INSTALL_PROFILES[host].name

function cli(parts: Partial<CliObserverRunner> & { calls?: string[] } = {}): CliObserverRunner {
  const calls = parts.calls ?? []
  return {
    run: parts.run ?? (async () => (calls.push('run'), { text: 'OK', model: 'm' })),
    runWithFiles: parts.runWithFiles ?? (async () => (calls.push('planted'), { text: 'nothing', model: 'm' })),
    probe: async () => ({ version: '1', binaryPath: '/x' }),
    listModels: parts.listModels ?? (async () => []),
  }
}

test('runCheck runs the OK check then the planted test for a CLI provider', async () => {
  const calls: string[] = []
  world = createWorld({ cliRunner: () => cli({ calls }) })
  const input = { host: 'codex', provider: 'codex-cli', model: 'gpt-x', credentialRef: null, enabled: true } as const
  expect(await runCheck(world.env, input, noCredentials)).toEqual({ ok: true })
  expect(calls).toEqual(['run', 'planted'])
})

test('runCheck reports a planted failure by class', async () => {
  world = createWorld({ cliRunner: () => cli({ runWithFiles: async () => { throw new ObserverError('tool_attempt', 'x') } }) })
  const input = { host: 'codex', provider: 'opencode-cli', model: 'm', credentialRef: null, enabled: true } as const
  expect(await runCheck(world.env, input, noCredentials)).toEqual({ ok: false, errorClass: 'tool_attempt' })
  world.env.cliRunnerFor = () => cli({ runWithFiles: async (prompt, files) => ({ text: files[0]?.content ?? '', model: 'm' }) })
  expect(await runCheck(world.env, input, noCredentials)).toEqual({ ok: false, errorClass: 'safety_check_failed' })
})

test('--yes ends the install on a planted failure; skip-check runs neither check', async () => {
  world = createWorld({ cliRunner: () => cli({ runWithFiles: async () => { throw new ObserverError('tool_attempt', 'x') } }) })
  const flags = [{ host: 'codex', provider: 'codex-cli', model: 'gpt-x' }] as const
  await expect(chooseObservers(world.env, ['codex'], { ...options, yes: true, flags })).rejects.toThrow(new ChoiceError('observer check for codex failed: tool_attempt'))
  world.checks.length = 0
  const [choice] = await chooseObservers(world.env, ['codex'], { ...options, yes: true, skipCheck: true, flags })
  expect(choice?.check).toBe('skipped')
  expect(choice?.credentialNote).toBe('no key needed')
  expect(world.checks).toEqual([])
  expect(describeInput(choice!.input)).toBe('codex-cli/gpt-x')
})

test('the prompt lists at most 20 models for a CLI provider and accepts a typed name', async () => {
  const names = Array.from({ length: 25 }, (_, index) => `model-${index + 1}`)
  world = createWorld({ interactive: true, answers: ['', 'codex-cli', 'model-3'], cliRunner: () => cli({ listModels: async () => names }) })
  const [choice] = await chooseObservers(world.env, ['codex'], { ...options, skipCheck: true })
  expect(choice?.input).toMatchObject({ provider: 'codex-cli', model: 'model-3' })
  expect(world.out.filter((line) => /^\s*model-\d+$/.test(line))).toHaveLength(20)
  expect(world.out).not.toContain('  model-21')
})

test('the model list drops names holding control or format characters (bidi overrides, zero-width)', async () => {
  const names = ['good-model', 'bad\u001b[31m', 'rtl\u202Eevil', 'zero\u200Bwidth', 'bom\uFEFF', 'also-good']
  world = createWorld({ interactive: true, answers: ['', 'codex-cli', 'good-model'], cliRunner: () => cli({ listModels: async () => names }) })
  await chooseObservers(world.env, ['codex'], { ...options, skipCheck: true })
  const listed = world.out.filter((line) => line.startsWith('  '))
  expect(listed).toEqual(['  good-model', '  also-good'])
  expect(world.out).toContain('codex-cli models (first 2):')
})

test('the prompt says the list is unavailable when listing fails, and still takes a typed name', async () => {
  world = createWorld({ interactive: true, answers: ['', 'opencode-cli', 'typed/name'], cliRunner: () => cli({ listModels: async () => { throw new ObserverError('cli_missing', 'secret path /x') } }) })
  const [choice] = await chooseObservers(world.env, ['opencode'], { ...options, skipCheck: true })
  expect(choice?.input).toMatchObject({ provider: 'opencode-cli', model: 'typed/name' })
  expect(world.out).toContain('model list unavailable (cli_missing); type a model name')
  expect(world.out.join('\n')).not.toContain('/x')
})

/** Records each question the plain prompt asks. */
function recordingAsk(w: FakeWorld): string[] {
  const asked: string[] = []
  const ask = w.env.io.ask
  w.env.io.ask = async (question) => (asked.push(question), ask(question))
  return asked
}

const CODEX_MISSING = async () => new Map([['codex-cli', 'codex not installed']] as const)

test('the plain prompt marks a provider whose CLI is missing and refuses it when typed', async () => {
  world = createWorld({ interactive: true, answers: ['', 'codex-cli:gpt-x', 'codex-cli', 'opencode-cli:m'] })
  const asked = recordingAsk(world)
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: CODEX_MISSING })
  expect(choice?.input).toMatchObject({ provider: 'opencode-cli', model: 'm' })
  expect(asked[1]).toContain('Providers: claude-cli, openrouter, codex-cli (codex not installed), opencode-cli, goose-cli, anthropic-api,')
  expect(asked[1]).toContain('a bare opencode-cli lists')
  expect(asked[1]).not.toContain('a bare codex-cli')
  expect(world.out.filter((line) => line === 'codex-cli cannot be picked: codex not installed')).toHaveLength(2)
})

test('the plain prompt does not keep a default whose CLI is missing', async () => {
  world = createWorld({ interactive: true, answers: ['', '', 'openrouter:some/model'], keychainRefs: ['openrouter'] })
  const asked = recordingAsk(world)
  const claudeMissing = async () => new Map([['claude-cli', 'claude not installed']] as const)
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: claudeMissing })
  expect(choice?.input).toMatchObject({ provider: 'openrouter', model: 'some/model' })
  expect(asked[1]).toContain('default claude-cli/haiku (claude not installed; pick another). Providers: claude-cli (claude not installed), openrouter,')
  expect(asked[1]).not.toContain('Press Enter to keep the default')
  expect(world.out).toContain('claude not installed; pick another')
})

test('with every CLI found the plain prompt lists every provider, and auggie-cli with why it cannot be picked', async () => {
  world = createWorld({ interactive: true, answers: ['', ''] })
  const asked = recordingAsk(world)
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: async () => new Map() })
  expect(choice?.origin).toBe('default')
  expect(asked[1]).toBe(
    'Observer for claude-code: default claude-cli/haiku. Providers: claude-cli, openrouter, codex-cli, opencode-cli, goose-cli, anthropic-api, openai-api, gemini-api, qwen-api, openai-compatible, ' +
      `auggie-cli (${UNPROVEN_CLI_PROVIDERS['auggie-cli']}).\n` +
      'Free: local (Ollama on this machine) or openrouter-free (text goes to OpenRouter).\n' +
      "Press Enter to keep the default, or type provider:model (a bare codex-cli or opencode-cli lists that CLI's models), or off (capture only, no summaries) > ",
  )
})

// ---- off: capture only ---------------------------------------------------------

test('the plain prompt takes "off": capture only, with no key asked and no model call', async () => {
  const calls: string[] = []
  world = createWorld({ interactive: true, answers: ['', 'off'], cliRunner: () => cli({ calls }) })
  const asked = recordingAsk(world)
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, missingClis: async () => new Map() })
  expect(choice?.input).toEqual({ host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: false, fallback: null })
  expect(choice?.origin).toBe('prompt')
  expect(choice?.check).toBe('not run (observer off)')
  expect(choice?.credential).toBeNull()
  expect(calls).toEqual([])
  expect(asked).toHaveLength(2)
  expect(asked[1]).toContain('or off (capture only, no summaries)')
  expect(describeInput(choice!.input)).toBe('off (capture only)')
})

test('--observer <host>=off turns that observer off and keeps the model it had', async () => {
  const flag = parseObserverFlag('codex=off')
  // The built-in choice for Codex rides along, for an agent with no saved row to keep.
  expect(flag).toEqual({ ok: true, value: { host: 'codex', provider: 'openrouter', model: 'openrouter/auto', off: true } })
  if (!flag.ok) throw new Error('flag did not parse')
  world = createWorld({})
  const saved = new Map([['codex', { host: 'codex', provider: 'codex-cli', model: 'gpt-x', credentialRef: null, enabled: true }]] as const)
  const [kept] = await chooseObservers(world.env, ['codex'], { ...options, yes: true, flags: [flag.value], saved })
  expect(kept?.input).toEqual({ host: 'codex', provider: 'codex-cli', model: 'gpt-x', credentialRef: null, enabled: false, fallback: null })
  expect(kept?.check).toBe('not run (observer off)')
  const [fresh] = await chooseObservers(world.env, ['codex'], { ...options, yes: true, flags: [flag.value] })
  expect(fresh?.input).toMatchObject({ host: 'codex', provider: 'openrouter', model: 'openrouter/auto', enabled: false })
  // Off needs no key, so none is asked for or stored.
  expect(fresh?.credential).toBeNull()
  // A model can be named "off" only with its provider in front.
  expect(parseObserverFlag('codex=openrouter:off')).toEqual({ ok: true, value: { host: 'codex', provider: 'openrouter', model: 'off' } })
})

// ---- modes: default, save, off ---------------------------------------------------

const HAIKU_ROW = { host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true } as const

test('--yes with --observer-mode save keeps the saved provider and sets save', async () => {
  world = createWorld({})
  const saved = new Map([['claude-code', HAIKU_ROW]] as const)
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, yes: true, saved, modes: [{ host: 'claude-code', mode: 'save' }] })
  expect(choice?.input).toEqual({ ...HAIKU_ROW, schedule: 'save', enabled: true, fallback: null })
  expect(choice?.check).toBe('unchanged')
})

test('--yes with --observer-mode switches a saved agent that is off back on, and tests it', async () => {
  world = createWorld({})
  const saved = new Map([['claude-code', { ...HAIKU_ROW, enabled: false }]] as const)
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, yes: true, skipCheck: true, saved, modes: [{ host: 'claude-code', mode: 'default' }] })
  expect(choice?.input).toEqual({ ...HAIKU_ROW, schedule: 'default', fallback: null })
  expect(choice).toMatchObject({ origin: 'flag', check: 'skipped' })
})

test('--yes without a mode flag keeps the saved schedule', async () => {
  world = createWorld({})
  const saved = new Map([['claude-code', { ...HAIKU_ROW, schedule: 'save' }]] as const)
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, yes: true, saved })
  expect(choice?.input.schedule).toBe('save')
})

test('--observer-mode off with no TTY and no --yes turns the agent off without asking', async () => {
  world = createWorld({ interactive: false })
  const saved = new Map([['claude-code', HAIKU_ROW]] as const)
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, saved, modes: [{ host: 'claude-code', mode: 'off' }] })
  expect(choice?.input).toEqual({ ...HAIKU_ROW, enabled: false, fallback: null })
  expect(choice?.check).toBe('not run (observer off)')
})

test('the plain prompt asks for the mode first, and off skips the provider question', async () => {
  world = createWorld({ interactive: true, answers: ['off'] })
  const asked = recordingAsk(world)
  const saved = new Map([['claude-code', { ...HAIKU_ROW, schedule: 'save' }]] as const)
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, saved, agentName, missingClis: async () => new Map() })
  expect(asked).toEqual(['Summaries for Claude Code: default, save or off (Enter for save) > '])
  expect(choice?.input).toEqual({ ...HAIKU_ROW, schedule: 'save', enabled: false, fallback: null })
})

test('the plain prompt puts the chosen mode on the provider picked next, and asks again on a word it does not know', async () => {
  world = createWorld({ interactive: true, answers: ['weekly', 'save', 'codex-cli:gpt-x'] })
  const asked = recordingAsk(world)
  const [choice] = await chooseObservers(world.env, ['codex'], { ...options, skipCheck: true, agentName, missingClis: async () => new Map() })
  expect(asked[0]).toBe(`Summaries for ${INSTALL_PROFILES.codex.name}: default, save or off (Enter for default) > `)
  expect(world.out).toContain('"default", "save" or "off" expected')
  expect(choice?.input).toEqual({ host: 'codex', provider: 'codex-cli', model: 'gpt-x', credentialRef: null, enabled: true, schedule: 'save', fallback: null })
})

test('a failed check in the plain prompt asks for another provider and keeps the mode already answered', async () => {
  let runs = 0
  const failingOnce = cli({ run: async () => { runs += 1; if (runs === 1) throw new ObserverError('exit_nonzero', 'x'); return { text: 'OK', model: 'm' } } })
  world = createWorld({ interactive: true, answers: ['save', 'codex-cli:gpt-x', 'codex-cli:gpt-y'], cliRunner: () => failingOnce })
  const asked = recordingAsk(world)
  const [choice] = await chooseObservers(world.env, ['codex'], { ...options, missingClis: async () => new Map() })
  expect(asked.filter((question) => question.startsWith('Summaries for '))).toHaveLength(1)
  expect(choice?.input).toEqual({ host: 'codex', provider: 'codex-cli', model: 'gpt-y', credentialRef: null, enabled: true, schedule: 'save', fallback: null })
})

test('describeInput names save mode', () => {
  expect(describeInput({ ...HAIKU_ROW, schedule: 'save' })).toBe('claude-cli/haiku, save mode')
  expect(describeInput({ ...HAIKU_ROW, schedule: 'default' })).toBe('claude-cli/haiku')
  expect(describeInput({ ...HAIKU_ROW, schedule: 'save', enabled: false })).toBe('off (capture only)')
})

test('withMode keeps the endpoint and credential ref', () => {
  const remote = settingsInputFor('codex', 'openai-compatible', 'llama-4', 'https://api.groq.com/openai/v1')
  expect(withMode({ ...remote, enabled: false }, 'save')).toEqual({ ...remote, enabled: true, schedule: 'save' })
  expect(withMode(remote, 'off')).toEqual({ ...remote, enabled: false })
})

// ---- API providers, endpoints and goose -------------------------------------------

test('settingsInputFor gives each API provider its own key ref, and a local OpenAI-compatible endpoint none', () => {
  expect(settingsInputFor('codex', 'anthropic-api', 'claude-haiku-5-5')).toEqual({ host: 'codex', provider: 'anthropic-api', model: 'claude-haiku-5-5', credentialRef: 'anthropic', enabled: true })
  expect(settingsInputFor('codex', 'qwen-api', 'qwen3.8-flash', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1')).toMatchObject({ credentialRef: 'dashscope', endpoint: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' })
  expect(settingsInputFor('codex', 'openai-compatible', 'llama3.2', 'http://127.0.0.1:11434/v1')).toMatchObject({ credentialRef: null, endpoint: 'http://127.0.0.1:11434/v1' })
  expect(settingsInputFor('codex', 'openai-compatible', 'llama-4', 'https://api.groq.com/openai/v1')).toMatchObject({ credentialRef: 'openai-compatible' })
  expect(settingsInputFor('codex', 'goose-cli', 'ollama/qwen2.5:1.5b').credentialRef).toBeNull()
})

test('describeInput names the endpoint of an endpoint provider', () => {
  expect(describeInput(settingsInputFor('codex', 'openai-compatible', 'llama3.2', 'http://127.0.0.1:1234/v1'))).toBe('openai-compatible/llama3.2 at http://127.0.0.1:1234/v1')
})

test('the plain prompt asks an endpoint provider for its address, offers a default, and refuses one the rules forbid', async () => {
  world = createWorld({ interactive: true, answers: ['', 'openai-compatible:llama3.2', 'http://example.com/v1', ''] })
  const asked = recordingAsk(world)
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: async () => new Map() })
  expect(choice?.input).toEqual({ host: 'claude-code', provider: 'openai-compatible', model: 'llama3.2', credentialRef: null, enabled: true, schedule: 'default', endpoint: 'http://127.0.0.1:11434/v1', fallback: null })
  expect(choice?.credentialNote).toBe('no key needed')
  expect(asked[2]).toBe('Endpoint for openai-compatible on claude-code (https, or http on this machine; Enter for http://127.0.0.1:11434/v1) > ')
  expect(world.out).toContain('the endpoint must use https unless it is on this machine (127.0.0.1, ::1 or localhost)')
})

test('Qwen takes the Singapore DashScope address by default and asks for its key', async () => {
  world = createWorld({ interactive: true, answers: ['', 'qwen-api:qwen3.8-flash', ''], keychainRefs: ['dashscope'] })
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: async () => new Map() })
  expect(choice?.input).toMatchObject({ provider: 'qwen-api', credentialRef: 'dashscope', endpoint: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' })
  expect(choice?.credentialNote).toContain('dashscope present')
})

test('the plain prompt refuses a goose model it cannot run safely, and auggie-cli with its reason', async () => {
  world = createWorld({ interactive: true, answers: ['', 'goose-cli:claude-code/sonnet', 'auggie-cli:x', 'goose-cli:ollama/qwen2.5:1.5b'] })
  const asked = recordingAsk(world)
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: async () => new Map() })
  expect(choice?.input).toMatchObject({ provider: 'goose-cli', model: 'ollama/qwen2.5:1.5b' })
  expect(world.out).toContain('goose-cli models are <provider>/<model>, provider one of anthropic, openai, google, openrouter, xai, ollama, tetrate')
  expect(world.out).toContain(`auggie-cli cannot be picked: ${UNPROVEN_CLI_PROVIDERS['auggie-cli']}`)
  expect(asked[1]).toContain(`auggie-cli (${UNPROVEN_CLI_PROVIDERS['auggie-cli']})`)
})

test('an agent whose own CLI cannot observe is told why before the question', async () => {
  world = createWorld({ interactive: true, answers: [''], keychainRefs: ['openrouter'] })
  await chooseObservers(world.env, ['gemini-cli'], { ...options, skipCheck: true, missingClis: async () => new Map(), observerNote: (host) => selfObserverNote(INSTALL_PROFILES[host]) })
  expect(selfObserverNote(INSTALL_PROFILES.codex)).toBeNull()
  expect(world.out).toContain(`Gemini CLI cannot summarise through its own CLI: ${NO_TOOLS_OFF}. Any provider below can.`)
})

test('--observer-endpoint gives an endpoint provider its address; Qwen without one takes the default', () => {
  expect(withObserverEndpoint([{ host: 'codex', provider: 'openai-compatible', model: 'm' }], 'http://localhost:1234/v1/')).toEqual({ ok: true, value: [{ host: 'codex', provider: 'openai-compatible', model: 'm', endpoint: 'http://localhost:1234/v1' }] })
  expect(withObserverEndpoint([{ host: 'codex', provider: 'qwen-api', model: 'm' }], null)).toEqual({ ok: true, value: [{ host: 'codex', provider: 'qwen-api', model: 'm', endpoint: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' }] })
  expect(withObserverEndpoint([{ host: 'codex', provider: 'openai-compatible', model: 'm' }], null)).toEqual({ ok: false, error: '--observer codex=openai-compatible:... needs --observer-endpoint <url>' })
  expect(withObserverEndpoint([{ host: 'codex', provider: 'openai-compatible', model: 'm' }], 'http://10.0.0.2/v1')).toEqual({ ok: false, error: '--observer-endpoint: the endpoint must use https unless it is on this machine (127.0.0.1, ::1 or localhost)' })
  expect(withObserverEndpoint([{ host: 'codex', provider: 'openrouter', model: 'm' }], 'https://x.example.com')).toEqual({ ok: false, error: '--observer-endpoint is only for an --observer naming qwen-api or openai-compatible' })
  expect(withObserverEndpoint([{ host: 'codex', provider: 'goose-cli', model: 'claude-code/x' }], null)).toEqual({ ok: false, error: '--observer codex=goose-cli:...: goose-cli models are <provider>/<model>, provider one of anthropic, openai, google, openrouter, xai, ollama, tetrate' })
})

test('a bare goose-cli asks for a model in goose\'s format, lists none, and refuses one it cannot run', async () => {
  world = createWorld({ interactive: true, answers: ['', 'goose-cli', 'ollama', 'ollama/qwen2.5:7b'], cliRunner: () => cli({ listModels: async () => { throw new Error('goose has no model list') } }) })
  const asked = recordingAsk(world)
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: async () => new Map() })
  expect(choice?.input).toMatchObject({ provider: 'goose-cli', model: 'ollama/qwen2.5:7b' })
  expect(asked[2]).toBe('Model for goose-cli on claude-code, as <goose provider>/<model> such as ollama/qwen2.5:7b > ')
  expect(world.out.some((line) => line.includes('model list unavailable'))).toBe(false)
  expect(world.out).toContain('goose-cli models are <provider>/<model>, provider one of anthropic, openai, google, openrouter, xai, ollama, tetrate')
})

test('a built-in object name is not taken for an unproven provider', async () => {
  world = createWorld({ interactive: true, answers: ['constructor', ''] })
  await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: async () => new Map() })
  expect(world.out.some((line) => line.startsWith('constructor cannot be picked'))).toBe(false)
})

test('the OpenAI-compatible observer offers the local LLM embedding address when no observer has one saved', () => {
  const embeddingUrl = 'http://127.0.0.1:1234/v1'
  expect(defaultEndpoint('openai-compatible', 'codex', undefined, embeddingUrl)).toBe(embeddingUrl)
  expect(defaultEndpoint('openai-compatible', 'codex', undefined, null)).toBe(LOCAL_ENDPOINT)
  const saved = new Map([['codex', { host: 'codex', provider: 'openai-compatible', model: 'm', credentialRef: null, enabled: true, endpoint: 'http://127.0.0.1:9/v1' }]]) as Parameters<typeof defaultEndpoint>[2]
  expect(defaultEndpoint('openai-compatible', 'codex', saved, embeddingUrl)).toBe('http://127.0.0.1:9/v1')
  expect(defaultEndpoint('qwen-api', 'codex', undefined, embeddingUrl)).not.toBe(embeddingUrl)
})

const TOKEN = 'sk-ant-oat01-FAKE-INSTALL-TOKEN-0000000'

test('--observer-token-stdin keeps a claude-cli token for the key store, and the install check runs on it', async () => {
  world = createWorld({ stdin: `${TOKEN}\n` })
  const seen: (string | null)[] = []
  world.env.runnerFor = (_settings, credentials) => ({ run: async () => (seen.push(credentials.get(CLAUDE_TOKEN_REF)), { text: 'ok', model: 'haiku' }) })
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, yes: true, observerTokenStdin: true })
  expect(choice?.input).toMatchObject({ provider: 'claude-cli' })
  expect(choice?.credential).toEqual({ ref: CLAUDE_TOKEN_REF, value: TOKEN })
  expect(choice?.credentialNote).toContain('long-lived token')
  expect(choice?.credentialNote).not.toContain(TOKEN)
  expect(seen).toEqual([TOKEN])
})

test('the wizard asks for a token once, masked, when the claude-cli login is failing on this machine; Enter keeps the CLI login', async () => {
  world = createWorld({ interactive: true, answers: ['', ''], secrets: [TOKEN], keychainRefs: ['openrouter'] })
  const asked: string[] = []
  const askSecret = world.env.io.askSecret
  world.env.io.askSecret = async (question) => (asked.push(question), askSecret(question))
  const choices = await chooseObservers(world.env, ['claude-code', 'opencode'], { ...options, skipCheck: true, missingClis: async () => new Map(), offerClaudeToken: true })
  expect(asked).toHaveLength(1)
  expect(asked[0]).toContain('claude setup-token')
  expect(asked[0]).toContain('not shown')
  expect(choices[0]?.credential).toEqual({ ref: CLAUDE_TOKEN_REF, value: TOKEN })

  world = createWorld({ interactive: true, answers: [''], secrets: [''] })
  const [kept] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: async () => new Map(), offerClaudeToken: true })
  expect(kept?.credential).toBeNull()
  expect(kept?.credentialNote).toBe('no key needed')
})

test('with the login working, the wizard asks nothing about a token', async () => {
  world = createWorld({ interactive: true, answers: [''] })
  const asked: string[] = []
  world.env.io.askSecret = async (question) => (asked.push(question), '')
  await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: async () => new Map() })
  expect(asked).toEqual([])
})

test('a claude-cli check that fails on its login offers the token, and passes on it', async () => {
  world = createWorld({ interactive: true, answers: [''], secrets: [TOKEN] })
  const seen: (string | null)[] = []
  world.env.runnerFor = (_settings, credentials) => ({
    run: async () => {
      const token = credentials.get(CLAUDE_TOKEN_REF)
      seen.push(token)
      if (token === null) throw new ObserverError('auth_expired', 'claude exited 1: OAuth session expired')
      return { text: 'ok', model: 'haiku' }
    },
  })
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, missingClis: async () => new Map() })
  expect(seen).toEqual([null, TOKEN])
  expect(choice).toMatchObject({ check: 'ok', credential: { ref: CLAUDE_TOKEN_REF, value: TOKEN } })
})

test('a stored token is not asked for again', async () => {
  world = createWorld({ interactive: true, answers: [''], keychainRefs: [CLAUDE_TOKEN_REF] })
  const asked: string[] = []
  world.env.io.askSecret = async (question) => (asked.push(question), '')
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: async () => new Map(), offerClaudeToken: true })
  expect(asked).toEqual([])
  expect(choice?.credentialNote).toContain('long-lived token present')
})

test('--observer-token-stdin is refused with no claude-cli observer, with a second stdin reader, or for a value that cannot be stored', async () => {
  world = createWorld({ stdin: TOKEN })
  await expect(chooseObservers(world.env, ['claude-code'], { ...options, yes: true, observerTokenStdin: true, flags: [{ host: 'claude-code', provider: 'openrouter', model: 'm' }], skipCheck: true, credentialStdin: true }))
    .rejects.toThrow(/stdin/)
  world = createWorld({ stdin: TOKEN, keychainRefs: ['openrouter'] })
  await expect(chooseObservers(world.env, ['claude-code'], { ...options, yes: true, observerTokenStdin: true, flags: [{ host: 'claude-code', provider: 'openrouter', model: 'm' }], skipCheck: true }))
    .rejects.toThrow('--observer-token-stdin is for the claude-cli observer, and no agent here uses it')
  world = createWorld({ stdin: 'has a space' })
  const refused = chooseObservers(world.env, ['claude-code'], { ...options, yes: true, observerTokenStdin: true, skipCheck: true })
  await expect(refused).rejects.toBeInstanceOf(ChoiceError)
  await expect(refused).rejects.not.toThrow(/has a space/)
})

// ---- free and local choices ------------------------------------------------------

const LOCAL_ROW = { host: 'claude-code', provider: 'openai-compatible', model: 'qwen2.5:3b', credentialRef: null, enabled: true, endpoint: LOCAL_ENDPOINT } as const
const FREE_ROW = { host: 'claude-code', provider: 'openrouter', model: 'z-ai/glm-5.3:free', credentialRef: 'openrouter', enabled: true } as const

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** Answers the two listings the plain prompt may ask; any other address is refused. */
function listingsFetch(w: FakeWorld, answers: { ollama?: () => Response; openrouter?: () => Response }, seen: string[] = []): void {
  w.env.fetch = async (url) => {
    seen.push(url)
    if (url === 'http://127.0.0.1:11434/api/tags') return answers.ollama?.() ?? Promise.reject(new Error('connection refused'))
    if (url === 'https://openrouter.ai/api/v1/models') return answers.openrouter?.() ?? Promise.reject(new Error('offline'))
    throw new Error(`unexpected fetch ${url}`)
  }
}

test('describeInput names a local or OpenRouter free row by preset, keeping save mode', () => {
  expect(describeInput(LOCAL_ROW)).toBe('Local model (Ollama) · qwen2.5:3b')
  expect(describeInput({ ...LOCAL_ROW, schedule: 'save' })).toBe('Local model (Ollama) · qwen2.5:3b, save mode')
  expect(describeInput(FREE_ROW)).toBe('OpenRouter free model · z-ai/glm-5.3:free')
  expect(describeInput(settingsInputFor('codex', 'openai-compatible', 'm', 'http://127.0.0.1:1234/v1'))).toBe('openai-compatible/m at http://127.0.0.1:1234/v1')
  expect(describeInput({ ...FREE_ROW, model: 'openrouter/auto' })).toBe('openrouter/openrouter/auto')
})

test('parseProviderModel takes local:<model> and openrouter-free:<id>', () => {
  expect(parseProviderModel('local:qwen2.5:3b')).toEqual({ provider: 'openai-compatible', model: 'qwen2.5:3b', endpoint: LOCAL_ENDPOINT })
  expect(parseProviderModel('openrouter-free:x')).toBeNull()
  expect(parseProviderModel('openrouter-free:x:free')).toEqual({ provider: 'openrouter', model: 'x:free' })
  expect(parseProviderModel('local:')).toBeNull()
})

test('--observer host=local:<model> needs no --observer-endpoint and refuses one', () => {
  expect(parseArgs(['install', '--observer', 'claude-code=local:qwen2.5:3b'])).toMatchObject({
    ok: true,
    value: { observers: [{ host: 'claude-code', provider: 'openai-compatible', model: 'qwen2.5:3b', endpoint: LOCAL_ENDPOINT }] },
  })
  expect(parseArgs(['install', '--observer', 'claude-code=local:qwen2.5:3b', '--observer-endpoint', LOCAL_ENDPOINT])).toEqual({ ok: false, error: '--observer-endpoint does not apply to local:<model>' })
  expect(parseArgs(['install', '--observer', 'claude-code=openrouter-free:a/b:free'])).toMatchObject({ ok: true, value: { observers: [{ provider: 'openrouter', model: 'a/b:free' }] } })
})

test('a bare local lists Ollama models with sizes and takes Enter for the suggested one', async () => {
  world = createWorld({ interactive: true, answers: ['', 'local', ''] })
  listingsFetch(world, { ollama: () => json({ models: [{ name: 'llama3.2:3b', size: 2e9 }, { name: 'qwen2.5:3b', size: 1.9e9 }, { name: 'nomic-embed-text' }] }) })
  const asked = recordingAsk(world)
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, agentName, missingClis: async () => new Map() })
  expect(choice?.input).toMatchObject({ provider: 'openai-compatible', model: 'qwen2.5:3b', endpoint: LOCAL_ENDPOINT, credentialRef: null })
  expect(world.out).toContain('Ollama models (first 2):')
  expect(world.out).toContain('  qwen2.5:3b  1.9 GB')
  expect(asked[2]).toBe('Local model for Claude Code (Enter for qwen2.5:3b) > ')
})

test('a bare local takes a typed model and shows at most 20 names', async () => {
  const models = Array.from({ length: 25 }, (_, index) => ({ name: `m${index + 1}:1b` }))
  world = createWorld({ interactive: true, answers: ['', 'local', 'm7:1b'] })
  listingsFetch(world, { ollama: () => json({ models }) })
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: async () => new Map() })
  expect(choice?.input).toMatchObject({ model: 'm7:1b' })
  expect(world.out.filter((line) => /^ {2}m\d+:1b$/.test(line))).toHaveLength(20)
  expect(world.out).toContain('Ollama models (first 20):')
})

test('a bare local with nothing answering says so and asks the provider question again', async () => {
  world = createWorld({ interactive: true, answers: ['', 'local', 'local', 'openrouter:a/b'], keychainRefs: ['openrouter'] })
  listingsFetch(world, { ollama: () => json('not json at all', 500) })
  const asked = recordingAsk(world)
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: async () => new Map() })
  expect(choice?.input).toMatchObject({ provider: 'openrouter', model: 'a/b' })
  expect(world.out.filter((line) => line === 'Ollama not found; install it from ollama.com and run kinfold install again')).toHaveLength(2)
  expect(asked.filter((question) => question.startsWith('Observer for claude-code'))).toHaveLength(3)
})

test('a bare local with only embedding models says Ollama has no chat models', async () => {
  world = createWorld({ interactive: true, answers: ['', 'local', 'off'] })
  listingsFetch(world, { ollama: () => json({ models: [{ name: 'nomic-embed-text:latest' }, { name: 'x', details: { family: 'bert' } }] }) })
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: async () => new Map() })
  expect(choice?.input.enabled).toBe(false)
  expect(world.out).toContain('Ollama has no chat models; run ollama pull qwen2.5:3b and run kinfold install again')
})

test('local:<model> typed at the prompt keeps the Ollama address without asking for one or listing', async () => {
  world = createWorld({ interactive: true, answers: ['', 'local:qwen2.5:3b'] })
  const seen: string[] = []
  listingsFetch(world, {}, seen)
  const asked = recordingAsk(world)
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: async () => new Map() })
  expect(choice?.input).toMatchObject({ provider: 'openai-compatible', model: 'qwen2.5:3b', endpoint: LOCAL_ENDPOINT, credentialRef: null })
  expect(seen).toEqual([])
  expect(asked.some((question) => question.startsWith('Endpoint for'))).toBe(false)
})

test('a bare openrouter-free lists the free ids, suggests the default and refuses an id without :free', async () => {
  world = createWorld({ interactive: true, answers: ['', 'openrouter-free', 'paid/model', ''], keychainRefs: ['openrouter'] })
  listingsFetch(world, { openrouter: () => json({ data: [{ id: 'a/b:free' }, { id: 'google/gemma-4-26b-a4b-it:free' }, { id: 'paid/model' }] }) })
  const asked = recordingAsk(world)
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, agentName, missingClis: async () => new Map() })
  expect(choice?.input).toMatchObject({ provider: 'openrouter', model: 'google/gemma-4-26b-a4b-it:free', credentialRef: 'openrouter' })
  expect(world.out).toContain('OpenRouter free models (first 2):')
  expect(world.out).toContain('a free OpenRouter model id ends in :free')
  expect(asked[2]).toBe('OpenRouter free model for Claude Code (Enter for google/gemma-4-26b-a4b-it:free) > ')
})

test('a bare openrouter-free that cannot read the list still takes a typed id', async () => {
  world = createWorld({ interactive: true, answers: ['', 'openrouter-free', 'x/y:free'], keychainRefs: ['openrouter'] })
  listingsFetch(world, {})
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: async () => new Map() })
  expect(choice?.input).toMatchObject({ provider: 'openrouter', model: 'x/y:free' })
  expect(world.out).toContain('free model list unavailable; type a model id')
})

test('openrouter-free:<id> without :free is refused at the prompt', async () => {
  world = createWorld({ interactive: true, answers: ['', 'openrouter-free:paid/model', 'openrouter-free:a/b:free'], keychainRefs: ['openrouter'] })
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: async () => new Map() })
  expect(choice?.input).toMatchObject({ provider: 'openrouter', model: 'a/b:free' })
  expect(world.out).toContain('a free OpenRouter model id ends in :free')
})

const LONG = 'x'.repeat(201)

test('modelProblem refuses a name over 200 characters or with a control character, for any provider', () => {
  expect(modelProblem('openrouter', 'a/b:free')).toBeNull()
  expect(modelProblem('openai-compatible', 'x'.repeat(200))).toBeNull()
  expect(modelProblem('openai-compatible', LONG)).toContain('at most 200 characters')
  expect(modelProblem('openrouter', 'a\u0007b:free')).toContain('control')
  expect(modelProblem('openrouter', 'a\u200bb:free')).toContain('control')
})

test('a bare local refuses a typed name that is too long and asks again', async () => {
  world = createWorld({ interactive: true, answers: ['', 'local', LONG, 'm7:1b'] })
  listingsFetch(world, { ollama: () => json({ models: [{ name: 'm7:1b' }] }) })
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: async () => new Map() })
  expect(choice?.input).toMatchObject({ model: 'm7:1b' })
  expect(world.out).toContain(modelProblem('openai-compatible', LONG)!)
})

test('a bare openrouter-free refuses a free id that is too long or has a control character', async () => {
  world = createWorld({ interactive: true, answers: ['', 'openrouter-free', `${LONG}:free`, 'a/b\u0007:free', 'x/y:free'], keychainRefs: ['openrouter'] })
  listingsFetch(world, {})
  const [choice] = await chooseObservers(world.env, ['claude-code'], { ...options, skipCheck: true, missingClis: async () => new Map() })
  expect(choice?.input).toMatchObject({ provider: 'openrouter', model: 'x/y:free' })
  expect(world.out.filter((line) => line.includes('at most 200 characters') || line.includes('control'))).toHaveLength(2)
})

test('--observer-endpoint skips local: flags and goes to the others; alone with local: it is refused', () => {
  const mixed = parseArgs(['install', '--observer', 'claude-code=local:x', '--observer', 'codex=openai-compatible:m', '--observer-endpoint', 'https://h.example.com/v1'])
  expect(mixed).toMatchObject({
    ok: true,
    value: { observers: [{ host: 'claude-code', endpoint: LOCAL_ENDPOINT }, { host: 'codex', endpoint: 'https://h.example.com/v1' }] },
  })
  expect(parseArgs(['install', '--observer', 'claude-code=local:x', '--observer-endpoint', 'https://h.example.com/v1'])).toEqual({ ok: false, error: '--observer-endpoint does not apply to local:<model>' })
})

// The wizard's last question about an agent's summaries: what happens while
// its main model is out of usage.

import { afterEach, expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { stripVTControlCharacters } from 'node:util'
import type { Choice, Prompts } from '../../../../resources/install-plan/ports'
import { LOCAL_ENDPOINT, OPENROUTER_FREE_DEFAULT_MODEL } from '../../../../resources/observer/free-models'
import { CLAUDE_TOKEN_REF } from '../../../../resources/observer/settings'
import { type ObserverFallback, ObserverError, type ObserverSettings } from '../../../../resources/observer/types'
import { NO_DB_KEYS } from '../../../../resources/sqlite/keys'
import { openStore } from '../../../../resources/store/db'
import { type ObserverSettingsInput, upsertObserverSettings } from '../../../../resources/store/observer-settings-store'
import { LOCAL_SETTINGS } from '../../../../resources/vectors/embedding-settings'
import type { InstallHost } from '../../../install/detect'
import { type ChoiceOptions, settingsInputFor } from '../../../install/observer-choice'
import { createPrompts } from '../../../install/prompt/prompts'
import { type SetupState, readSetupState } from '../../../install/setup/prefill'
import { type SetupAnswers, runWizard } from '../../../install/setup/wizard'
import { fakeTerminal } from '../prompt/fake-terminal'
import { type FakeWorld, createWorld } from '../test-support'

let world: FakeWorld | null = null
afterEach(async () => {
  await world?.cleanup()
  world = null
})

const HOST = 'claude-code'
const MAIN: ObserverSettingsInput = { host: HOST, provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, schedule: 'default' }
const FREE: ObserverFallback = { provider: 'openrouter', model: 'a/b:free', credentialRef: 'openrouter' }
const LOCAL: ObserverFallback = { provider: 'openai-compatible', model: 'llama3.2:3b', credentialRef: null, endpoint: LOCAL_ENDPOINT }
const ANTHROPIC: ObserverFallback = { provider: 'anthropic-api', model: 'claude-haiku-5-5', credentialRef: 'anthropic' }
const OPENROUTER_MAIN: ObserverSettingsInput = { ...settingsInputFor(HOST, 'openrouter', 'openrouter/auto'), schedule: 'default' }

const FALLBACK = 'When claude-cli:haiku is out of usage, Claude Code:'
const MODE = 'Summaries for Claude Code:'
const OBSERVER = 'Observer for claude-code:'
const SERVICE = 'Fallback service for Claude Code:'
const SUMMARY = 'Your choices'
const WAITS = 'Waits for the reset'
const LOCAL_ROW = 'Uses Local model (qwen2.5:3b)'
const FREE_ROW = 'Uses OpenRouter free model'
const OTHER_ROW = 'Uses another model…'
const SAME = 'same service as the main model'
const OLLAMA_NOT_FOUND = 'Ollama not found; install it from ollama.com and run kinfold install again'
const OLLAMA_NO_CHAT = 'Ollama has no chat models; run ollama pull qwen2.5:7b and run kinfold install again'

const OLLAMA_URL = 'http://127.0.0.1:11434/api/tags'
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/models'
const MODELS = ['llama3.2:3b', 'qwen2.5:3b']

interface Drawn {
  question: string
  choices: readonly Choice<string>[]
  initial: string
}

interface RunOptions {
  /** The agent's saved row; absent: a first choice, with the built-in default. */
  saved?: ObserverSettingsInput
  /** Answers by question: a select's by row label, a text's as typed. A list is used up in turn; anything else takes the default. */
  answers?: Readonly<Record<string, readonly string[]>>
  choice?: Partial<ChoiceOptions>
  hosts?: InstallHost[]
  /** Ollama's models; null: it does not answer. */
  ollama?: readonly string[] | null
  state?: Partial<SetupState>
  world?: Parameters<typeof createWorld>[0]
}

interface Run {
  w: FakeWorld
  answers: SetupAnswers
  drawn: Drawn[]
  questions: string[]
  summary: string[]
  fetched: string[]
}

const NO_CHOICE: ChoiceOptions = { yes: false, dryRun: false, skipCheck: false, replaceCredential: false, credentialStdin: false, flags: [] }

/** The real wizard over prompts that answer by question and record every row drawn. */
async function run(options: RunOptions = {}): Promise<Run> {
  const w = createWorld({ interactive: true, terminal: fakeTerminal([]), claudeVersion: '2.0.0', codexVersion: '1.0.0', keychainRefs: ['openrouter', 'anthropic'], ...options.world })
  world = w
  const fetched: string[] = []
  const base = w.env.fetch
  const ollama = options.ollama === undefined ? MODELS : options.ollama
  w.env.fetch = async (url, init) => {
    if (url !== OLLAMA_URL && url !== OPENROUTER_URL) return base(url, init)
    fetched.push(url)
    if (url === OPENROUTER_URL) return Response.json({ data: [{ id: OPENROUTER_FREE_DEFAULT_MODEL }] })
    if (ollama === null) throw new TypeError('connection refused')
    return Response.json({ models: ollama.map((name) => ({ name, size: 1_000_000_000, details: { family: 'llama' } })) })
  }
  if (options.saved !== undefined) {
    mkdirSync(w.dataDir, { recursive: true })
    const store = openStore(w.dataDir, { keys: NO_DB_KEYS })
    try {
      upsertObserverSettings(store.db, options.saved, 1)
    } finally {
      store.db.close()
    }
  }
  const drawn: Drawn[] = []
  const questions: string[] = []
  const summary: string[] = []
  const left = new Map(Object.entries(options.answers ?? {}).map(([question, given]) => [question, [...given]]))
  const next = (question: string): string | undefined => (questions.push(question), left.get(question)?.shift())
  const prompts: Prompts = {
    ...createPrompts(fakeTerminal([])),
    select: async (question, choices, initial) => {
      drawn.push({ question, choices, initial })
      const label = next(question)
      const row = choices.find((choice) => (label === undefined ? choice.value === initial : choice.label === label))
      if (row === undefined || row.disabled !== undefined) throw new Error(`no open row ${label ?? initial} at ${question}`)
      return row.value
    },
    text: async (question, initial) => next(question) ?? initial,
    confirm: async (question, initial) => (next(question), initial),
    section: (title, rows) => {
      if (title === SUMMARY) summary.push(...rows.map((row) => stripVTControlCharacters(row.text)))
    },
  }
  const state: SetupState = { ...(await readSetupState(w.env)), ...options.state }
  const choice: ChoiceOptions = { ...NO_CHOICE, ...options.choice }
  const flags = { dataDir: null, hosts: options.hosts ?? [HOST], observers: choice.flags, noEncrypt: true, port: null, noUpdateCheck: false, noAutoUpdate: false, autoUpdate: false, yes: false, embeddings: LOCAL_SETTINGS }
  const answers = await runWizard(w.env, prompts, state, flags as Parameters<typeof runWizard>[3], choice)
  return { w, answers, drawn, questions, summary, fetched }
}

const rowsOf = ({ drawn }: Run, question: string): Omit<Choice<string>, 'value'>[] => drawn.find((entry) => entry.question === question)!.choices.map(({ value: _, ...row }) => row)
const startOf = ({ drawn }: Run, question: string): string | undefined => {
  const entry = drawn.find((candidate) => candidate.question === question)!
  return entry.choices.find((choice) => choice.value === entry.initial)?.label
}
const times = ({ questions }: Run, question: string): number => questions.filter((asked) => asked === question).length
const fallbacksAsked = ({ questions }: Run): string[] => questions.filter((asked) => asked.includes('is out of usage'))
const fallbackOf = ({ answers }: Run): ObserverFallback | null | undefined => answers.observers[0]?.input.fallback
const checked = (w: FakeWorld): string[] => w.checks.map((settings: ObserverSettings) => settings.provider)
const failingOnce = (provider: string) => {
  let failed = false
  return (settings: ObserverSettings) => ({
    run: async () => {
      if (settings.provider === provider && !failed) {
        failed = true
        throw new ObserverError('http_error', 'x')
      }
      return { text: 'OK', model: 'm' }
    },
  })
}

// ---- the rows ---------------------------------------------------------------------

const WAITS_ROW = { label: WAITS, hint: 'summaries pause, nothing is lost, they resume after the reset' }
const FREE_CHOICE = { label: FREE_ROW, hint: 'free, text goes to OpenRouter, free models may log it' }

test('with no saved fallback the question starts on Waits, and Enter saves none', async () => {
  const result = await run()
  expect(rowsOf(result, FALLBACK)).toEqual([WAITS_ROW, { label: LOCAL_ROW, hint: 'free, on this machine' }, FREE_CHOICE, { label: OTHER_ROW }])
  expect(startOf(result, FALLBACK)).toBe(WAITS)
  expect(result.questions.indexOf(FALLBACK)).toBe(result.questions.indexOf(OBSERVER) + 1)
  expect(fallbackOf(result)).toBeNull()
})

test('a saved fallback is the first row, and Enter keeps it untested', async () => {
  const result = await run({ saved: { ...MAIN, fallback: FREE } })
  expect(rowsOf(result, FALLBACK)).toHaveLength(5)
  expect(rowsOf(result, FALLBACK)[0]).toEqual({ label: 'Keeps OpenRouter free model · a/b:free', hint: 'saved' })
  expect(startOf(result, FALLBACK)).toBe('Keeps OpenRouter free model · a/b:free')
  expect(fallbackOf(result)).toEqual(FREE)
  expect(result.w.checks).toEqual([])
})

test('Waits removes a saved fallback', async () => {
  expect(fallbackOf(await run({ saved: { ...MAIN, fallback: FREE }, answers: { [FALLBACK]: [WAITS] } }))).toBeNull()
})

test('the Local row is closed with its own reason when Ollama has nothing to run', async () => {
  for (const [ollama, reason] of [[null, OLLAMA_NOT_FOUND], [['nomic-embed-text'], OLLAMA_NO_CHAT]] as const) {
    expect(rowsOf(await run({ ollama }), FALLBACK)[1]).toEqual({ label: 'Uses Local model', disabled: reason })
    await world?.cleanup()
    world = null
  }
})

test('a row on the main model\'s service is closed as that, before any Ollama reason', async () => {
  const openrouter = await run({ saved: OPENROUTER_MAIN })
  expect(rowsOf(openrouter, 'When openrouter:openrouter/auto is out of usage, Claude Code:')[2]).toEqual({ label: FREE_ROW, disabled: SAME })
  await openrouter.w.cleanup()
  const remote: ObserverSettingsInput = { ...settingsInputFor(HOST, 'openai-compatible', 'm', 'https://api.example.com/v1'), credentialRef: 'openrouter' }
  const server = await run({ saved: remote, ollama: null })
  expect(rowsOf(server, 'When openai-compatible:m is out of usage, Claude Code:')[1]).toEqual({ label: 'Uses Local model', disabled: SAME })
})

// ---- what each row asks next --------------------------------------------------------

test('Local asks which of Ollama\'s models, with no address or key', async () => {
  const result = await run({ answers: { [FALLBACK]: [LOCAL_ROW], 'Local model for Claude Code:': ['llama3.2:3b'] } })
  expect(startOf(result, 'Local model for Claude Code:')).toBe('qwen2.5:3b')
  expect(fallbackOf(result)).toEqual(LOCAL)
  expect(checked(result.w)).toEqual(['claude-cli', 'openai-compatible'])
  expect(result.fetched).toEqual([OLLAMA_URL])
})

test('the Local row names the saved Local fallback\'s model while Ollama has it', async () => {
  const result = await run({ saved: { ...MAIN, fallback: LOCAL } })
  expect(rowsOf(result, FALLBACK)[2]?.label).toBe('Uses Local model (llama3.2:3b)')
})

test('OpenRouter free reads the free list only once picked', async () => {
  const result = await run({ answers: { [FALLBACK]: [FREE_ROW] } })
  expect(result.fetched).toEqual([OLLAMA_URL, OPENROUTER_URL])
  expect(fallbackOf(result)).toEqual({ ...FREE, model: OPENROUTER_FREE_DEFAULT_MODEL })
})

test('another model asks for the service, closing the main one and each missing CLI, then the model', async () => {
  const result = await run({ answers: { [FALLBACK]: [OTHER_ROW], [SERVICE]: ['anthropic-api'] } })
  const rows = rowsOf(result, SERVICE)
  expect(rows.find((row) => row.label === 'claude-cli')).toEqual({ label: 'claude-cli', disabled: SAME })
  expect(rows.find((row) => row.label === 'opencode-cli')).toEqual({ label: 'opencode-cli', disabled: 'opencode not installed' })
  expect(rows.find((row) => row.label === 'codex-cli')).toEqual({ label: 'codex-cli' })
  expect(rows.find((row) => row.label === 'anthropic-api')).toEqual({ label: 'anthropic-api', hint: 'your Anthropic API key' })
  expect(startOf(result, SERVICE)).toBe('openrouter')
  expect(result.questions).toContain('Model for anthropic-api on claude-code:')
  expect(fallbackOf(result)).toEqual(ANTHROPIC)
})

test('another model on an endpoint service asks for its address too', async () => {
  const endpoint = 'Endpoint for openai-compatible on claude-code (https, or http on this machine; Enter for http://127.0.0.1:11434/v1):'
  const result = await run({ answers: { [FALLBACK]: [OTHER_ROW], [SERVICE]: ['openai-compatible'], 'Model for openai-compatible on claude-code:': ['m'], [endpoint]: ['http://127.0.0.1:1234/v1'] } })
  expect(fallbackOf(result)).toEqual({ provider: 'openai-compatible', model: 'm', credentialRef: null, endpoint: 'http://127.0.0.1:1234/v1' })
})

test('another model starts on the saved fallback\'s service and model', async () => {
  const saved: ObserverFallback = { ...ANTHROPIC, model: 'my-model' }
  const result = await run({ saved: { ...MAIN, fallback: saved }, answers: { [FALLBACK]: [OTHER_ROW] } })
  expect(startOf(result, SERVICE)).toBe('anthropic-api')
  expect(fallbackOf(result)).toEqual(saved)
})

// ---- when it is asked ----------------------------------------------------------------

test('not asked for Off, for a Local main model, or for an agent --observer answered; each keeps the saved fallback', async () => {
  const off = await run({ saved: { ...MAIN, fallback: FREE }, answers: { [MODE]: ['Off'] } })
  const local = await run({ saved: { ...settingsInputFor(HOST, 'openai-compatible', 'qwen2.5:3b', LOCAL_ENDPOINT), fallback: FREE } })
  const flagged = await run({ saved: { ...MAIN, fallback: FREE }, choice: { flags: [{ host: HOST, provider: 'claude-cli', model: 'sonnet' }] } })
  for (const result of [off, local, flagged]) {
    expect(fallbacksAsked(result)).toEqual([])
    expect(fallbackOf(result)).toEqual(FREE)
    if (result !== flagged) await result.w.cleanup()
  }
})

test('--observer-fallback answers the question, with a model or with none', async () => {
  const named = await run({ choice: { fallbacks: [{ host: HOST, fallback: FREE }] } })
  expect(fallbacksAsked(named)).toEqual([])
  expect(fallbackOf(named)).toEqual(FREE)
  expect(checked(named.w)).toEqual(['claude-cli', 'openrouter'])
  await named.w.cleanup()
  const none = await run({ saved: { ...MAIN, fallback: FREE }, choice: { fallbacks: [{ host: HOST, fallback: null }] } })
  expect(fallbacksAsked(none)).toEqual([])
  expect(fallbackOf(none)).toBeNull()
})

test('a failed fallback check asks this question again, not the main model\'s', async () => {
  const result = await run({ answers: { [FALLBACK]: [FREE_ROW, LOCAL_ROW] }, world: { runner: failingOnce('openrouter') } })
  expect([times(result, FALLBACK), times(result, OBSERVER), times(result, MODE)]).toEqual([2, 1, 1])
  expect(checked(result.w)).toEqual(['claude-cli', 'openrouter', 'openai-compatible'])
  expect(fallbackOf(result)).toMatchObject({ provider: 'openai-compatible', model: 'qwen2.5:3b' })
})

test('a flagged fallback that fails its check is asked for, even where --observer answered the main model', async () => {
  const result = await run({ choice: { flags: [{ host: HOST, provider: 'claude-cli', model: 'haiku' }], fallbacks: [{ host: HOST, fallback: FREE }] }, world: { runner: failingOnce('openrouter') } })
  expect(result.questions.filter((asked) => asked === FALLBACK || asked === OBSERVER)).toEqual([FALLBACK])
  expect(fallbackOf(result)).toBeNull()
})

test('a main model picked after its --observer flag failed is asked about its fallback', async () => {
  const result = await run({ choice: { flags: [{ host: HOST, provider: 'openrouter', model: 'openrouter/auto' }] }, world: { runner: failingOnce('openrouter') } })
  expect(result.questions.filter((asked) => asked === FALLBACK || asked === OBSERVER)).toEqual([OBSERVER, FALLBACK])
})

test('Ollama is asked once for two agents that both pick it as the fallback', async () => {
  const codex = 'When claude-cli:haiku is out of usage, Codex:'
  const result = await run({ hosts: [HOST, 'codex'], answers: { [FALLBACK]: [LOCAL_ROW], 'Observer for codex:': ['claude-cli'], 'Model for claude-cli on codex:': ['haiku'], [codex]: [LOCAL_ROW] } })
  expect(result.answers.observers.map((choice) => choice.input.fallback?.provider)).toEqual(['openai-compatible', 'openai-compatible'])
  expect(result.fetched).toEqual([OLLAMA_URL])
})

// ---- the saved fallback and the token ---------------------------------------------------

test('moving the main model to the saved fallback\'s service drops the fallback, says so, and asks with no Keeps row', async () => {
  const result = await run({ saved: { ...MAIN, fallback: FREE }, answers: { [OBSERVER]: ['openrouter'], 'Model for openrouter on claude-code:': ['openrouter/auto'] } })
  expect(result.w.out).toContain('fallback for claude-code removed: it uses the same service as the new model')
  expect(rowsOf(result, 'When openrouter:openrouter/auto is out of usage, Claude Code:')[0]).toEqual(WAITS_ROW)
  expect(result.answers.observers[0]?.input).toMatchObject({ provider: 'openrouter', fallback: null })
})

const UNREAD = { saved: MAIN, state: { unreadFallbacks: [HOST] } } satisfies RunOptions

test('a saved fallback that could not be read has a first row of its own, and Enter leaves it as it is stored', async () => {
  const result = await run(UNREAD)
  expect(rowsOf(result, FALLBACK).slice(0, 2)).toEqual([{ label: 'Keeps the saved fallback, if there is one', hint: 'could not be read' }, WAITS_ROW])
  expect(startOf(result, FALLBACK)).toBe('Keeps the saved fallback, if there is one')
  expect(result.answers.observers[0]?.input).not.toHaveProperty('fallback')
  expect(result.w.out).toContain('fallback for claude-code: the saved one could not be read; if there is one, it is kept')
  expect(result.summary).toContain('Observer        claude-code: claude-cli/haiku (unchanged); saved fallback kept, could not be read')
})

test('Waits removes a saved fallback that could not be read, at once or after a pick that failed', async () => {
  const picked = await run({ ...UNREAD, answers: { [FALLBACK]: [WAITS] } })
  expect(fallbackOf(picked)).toBeNull()
  expect(picked.summary).toContain('Observer        claude-code: claude-cli/haiku (unchanged)')
  await picked.w.cleanup()
  const failed = await run({ ...UNREAD, answers: { [FALLBACK]: [FREE_ROW, WAITS] }, world: { runner: failingOnce('openrouter') } })
  expect(times(failed, FALLBACK)).toBe(2)
  expect(fallbackOf(failed)).toBeNull()
})

test('a saved fallback whose CLI is gone says so on its row', async () => {
  const fallback: ObserverFallback = { provider: 'opencode-cli', model: 'a/b', credentialRef: null }
  const result = await run({ saved: { ...MAIN, fallback } })
  expect(rowsOf(result, FALLBACK)[0]).toEqual({ label: 'Keeps opencode-cli/a/b', hint: 'saved', warn: 'opencode not installed; pick another' })
  expect(fallbackOf(result)).toEqual(fallback)
})

const CLAUDE_FALLBACK: ObserverFallback = { provider: 'claude-cli', model: 'haiku', credentialRef: null }

test('--observer-token-stdin is taken for a claude-cli fallback, chosen here or kept', async () => {
  const token = { stdin: 'sk-ant-oat01-FAKE\n' }
  const chosen = await run({ saved: OPENROUTER_MAIN, choice: { observerTokenStdin: true, fallbacks: [{ host: HOST, fallback: CLAUDE_FALLBACK }] }, world: token })
  expect(chosen.answers.observers[0]?.fallbackCredential).toEqual({ ref: CLAUDE_TOKEN_REF, value: 'sk-ant-oat01-FAKE' })
  await chosen.w.cleanup()
  const kept = await run({ saved: { ...OPENROUTER_MAIN, fallback: CLAUDE_FALLBACK }, choice: { observerTokenStdin: true }, world: token })
  expect(kept.answers.observers[0]).toMatchObject({ input: { fallback: CLAUDE_FALLBACK }, fallbackCredential: { ref: CLAUDE_TOKEN_REF, value: 'sk-ant-oat01-FAKE' } })
})

test('a saved main model on a service this build does not know is named before the choice that replaces it', async () => {
  const result = await run({ state: { unknownObservers: [{ host: HOST, provider: 'nope' }, { host: 'codex', provider: 'nope' }], unreadFallbacks: [HOST] } })
  expect(result.w.out.filter((line) => line.startsWith('saved observer for'))).toEqual(['saved observer for claude-code: this Kinfold does not know its service "nope", so the choice made here replaces it'])
  expect(result.answers.observers[0]?.input).not.toHaveProperty('fallback')
})

test('the known fallback of a main model this build does not know is offered, and dropped when the new main model uses its service', async () => {
  const state = { unknownObservers: [{ host: HOST, provider: 'nope', fallback: FREE }] } satisfies Partial<SetupState>
  const kept = await run({ state })
  expect(fallbackOf(kept)).toEqual(FREE)
  await kept.w.cleanup()
  const moved = await run({ state, choice: { yes: true, flags: [{ host: HOST, provider: 'openrouter', model: 'openrouter/auto' }] } })
  expect(moved.w.out).toContain('fallback for claude-code removed: it uses the same service as the new model')
  expect(fallbackOf(moved)).toBeNull()
})

test('the review names each agent\'s fallback', async () => {
  const result = await run({ saved: { ...MAIN, fallback: FREE } })
  expect(result.summary).toContain('Observer        claude-code: claude-cli/haiku (unchanged); falls back to OpenRouter free model · a/b:free')
})

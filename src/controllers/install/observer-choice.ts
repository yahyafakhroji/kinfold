// The per-host observer choice: keep the built-in default or name a
// provider and model, from --observer, --yes or a prompt. A choice is saved
// only after one tiny call through that provider's real runner answers, so a
// broken choice is caught at install time, not at the first batch. There is
// no silent fallback: a failed check is reported by its error class and asked
// again, or under --yes ends the install with a non-zero exit.

import { type CredentialProvider, NO_CREDENTIALS, assertStorableValue, isSystemCredentialRef } from '../../resources/secrets/credentials'
import { type KeyStore, credentialProviderOf } from '../../resources/secrets/key-store'
import { CHECK_PROMPT } from '../../resources/observer/check-prompt'
import type { AgentProfile } from '../../plugins/agents/profile'
import type { Parsed } from '../../resources/context/types'
import { DASHSCOPE_DEFAULT_ENDPOINT, checkEndpoint, isLoopbackEndpoint } from '../../resources/observer/endpoint'
import { LOCAL_ENDPOINT, OPENROUTER_FREE_DEFAULT_MODEL, formatSize, listOllamaModels, listOpenRouterFreeModels, observerLabel, presetOf, suggestedFreeModel, suggestedLocalModel } from '../../resources/observer/free-models'
import { parseGooseModel } from '../../resources/observer/runners/goose-cli'
import { CLAUDE_TOKEN_REF, DEFAULT_CREDENTIAL_REFS, OPENAI_COMPATIBLE_CREDENTIAL_REF, builtInSettings, credentialRefFor, isEndpointProvider } from '../../resources/observer/settings'
import { runPlantedCheck } from '../../resources/observer/planted-check'
import {
  CLI_LOGIN_PROVIDERS,
  type CliLoginProvider,
  ENDPOINT_PROVIDERS,
  type EndpointProvider,
  OBSERVER_PROVIDERS,
  type ObserverFallback,
  type ObserverProvider,
  type ObserverMode,
  type ObserverSettings,
  UNPROVEN_CLI_PROVIDERS,
  observerMode,
  toObserverError,
} from '../../resources/observer/types'
import type { ObserverSettingsInput } from '../../resources/store/observer-settings-store'
import type { InstallHost } from './detect'
import type { InstallEnv } from '../../resources/install-plan/env'
import type { MissingClis } from './observer-clis'
import { keyStoreOf } from './key-store-choice'
import { type FallbackFlag, plainFallbackAsker, settlePipedInput, withFallback } from './observer-fallback'
import { isCliLoginProvider } from '../../resources/observer/types'

export const MAX_CHOICE_ATTEMPTS = 5

/** The most models an install question lists. */
export const MAX_LISTED_MODELS = 20
const MAX_MODEL_NAME_CHARS = 200

export { CHECK_PROMPT }

export interface ObserverFlag {
  host: InstallHost
  provider: ObserverProvider
  model: string
  /** From --observer-endpoint, for an endpoint provider (withObserverEndpoint). */
  endpoint?: string
  /** `--observer <host>=off`: capture only. The provider and model are then the built-in ones, used when the agent has no saved row to keep. */
  off?: true
}

/** `--observer-mode <host>=<mode>`: when that agent's summaries run, or off. */
export interface ObserverModeFlag {
  host: InstallHost
  mode: ObserverMode
}

/** The mode question's rows, in the wizard and (as words) in the plain prompt. */
export const MODE_CHOICES: readonly { value: ObserverMode; label: string; hint: string }[] = [
  { value: 'default', label: 'Default', hint: 'memories after every turn · about one model call a minute while you work' },
  { value: 'save', label: 'Save', hint: 'one summary when the session ends · fewest calls; memories arrive after you stop' },
  { value: 'off', label: 'Off', hint: 'capture only, no summaries · no model calls, nothing new to recall' },
]

/** What the wizard and the plain prompt call the choice that stops summaries for one agent. */
export const OFF_LABEL = 'off (capture only, no summaries)'

export interface ChoiceOptions {
  yes: boolean
  dryRun: boolean
  skipCheck: boolean
  replaceCredential: boolean
  credentialStdin: boolean
  /** --observer-token-stdin: the claude-cli observer's long-lived token (from `claude setup-token`) is read from stdin. */
  observerTokenStdin?: boolean
  /** The claude-cli login is failing on this machine (the daemon backs off on it): ask for a token where a question can be asked. */
  offerClaudeToken?: boolean
  flags: readonly ObserverFlag[]
  /** --observer-mode: each named agent's mode, put on whatever provider it ends up with. */
  modes?: readonly ObserverModeFlag[]
  /** --observer-fallback: each named agent's fallback, or none. */
  fallbacks?: readonly FallbackFlag[]
  /** What each host has now (setup/prefill.ts); under --yes a host with no flag keeps its row instead of taking the built-in default. */
  saved?: ReadonlyMap<InstallHost, ObserverSettingsInput>
  /** Whether this host may have a saved fallback that `saved` does not show, because it could not be read; it is then left as stored. */
  fallbackUnread?: (host: InstallHost) => boolean
  /** The saved fallback of an agent `saved` leaves out, because its main model's service is unknown. */
  strandedFallback?: (host: InstallHost) => ObserverFallback | undefined
  /** The local LLM address the embeddings use, offered for an OpenAI-compatible observer; read only when that question is asked. */
  embeddingUrl?: () => Promise<string | null>
  /** The providers whose CLI is not on this machine; read only when a question is asked, so a run that asks nothing looks for no CLI. Absent: every provider is offered. */
  missingClis?: () => Promise<MissingClis>
  /**
   * What the question says first about the agent's own CLI (selfObserverNote).
   * Passed in by the caller, which holds the profile table: importing it here
   * would load the profiles from inside a profile's own imports.
   */
  observerNote?: (host: InstallHost) => string | null
  /** The agent's profile name, as the wizard shows it; passed in for the same reason as observerNote. Absent: the host id. */
  agentName?: (host: InstallHost) => string
}

export interface PendingCredential {
  ref: string
  value: string
}

export interface ObserverChoice {
  input: ObserverSettingsInput
  origin: 'default' | 'flag' | 'prompt' | 'saved'
  /** A key entered this run, stored in the key store only once the plan runs. */
  credential: PendingCredential | null
  /** The same for the fallback's key or token; absent until withFallback has run. */
  fallbackCredential?: PendingCredential | null
  /** How a new fallback's own check went; absent when there is none or the saved one was kept. */
  fallbackCheck?: ObserverChoice['check']
  credentialNote: string
  check: 'ok' | 'skipped' | 'unchanged' | 'not run (dry run)' | 'not run (observer off)'
}

/** Ends the install with a non-zero exit; the message carries no secret. */
export class ChoiceError extends Error {
  override readonly name = 'ChoiceError'
}

/** A server on this machine needs no key; one across the network gets the OpenAI-compatible key-store entry. */
function defaultRef(provider: ObserverProvider, endpoint: string | undefined): string | null {
  if (provider === 'openai-compatible') return endpoint !== undefined && isLoopbackEndpoint(endpoint) ? null : OPENAI_COMPATIBLE_CREDENTIAL_REF
  return DEFAULT_CREDENTIAL_REFS[provider] ?? null
}

export function settingsInputFor(host: string, provider: ObserverProvider, model: string, endpoint?: string): ObserverSettingsInput {
  const withEndpoint = endpoint !== undefined && isEndpointProvider(provider) ? { endpoint } : {}
  return { host, provider, model, credentialRef: defaultRef(provider, endpoint), enabled: true, ...withEndpoint }
}

export function asSettings(input: ObserverSettingsInput): ObserverSettings {
  return { provider: input.provider, model: input.model, credentialRef: input.credentialRef, enabled: input.enabled, source: 'host', ...(input.endpoint === undefined ? {} : { endpoint: input.endpoint }) }
}

export function defaultInput(host: InstallHost): ObserverSettingsInput {
  const builtIn = builtInSettings(host)
  return settingsInputFor(host, builtIn.provider, builtIn.model)
}

export const FREE_ALIAS = 'openrouter-free:'
const FREE_SUFFIX = ':free'

/** "provider:model"; the model may itself contain ':' or '/'. `local:<model>` and `openrouter-free:<id>` name the two free presets. */
export function parseProviderModel(value: string): { provider: ObserverProvider; model: string; endpoint?: string } | null {
  const at = value.indexOf(':')
  if (at <= 0) return null
  const provider = value.slice(0, at).trim()
  const model = value.slice(at + 1).trim()
  if (model === '') return null
  if (provider === 'local') return { provider: 'openai-compatible', model, endpoint: LOCAL_ENDPOINT }
  if (provider === 'openrouter-free') return model.endsWith(FREE_SUFFIX) ? { provider: 'openrouter', model } : null
  if (!OBSERVER_PROVIDERS.includes(provider as ObserverProvider)) return null
  return { provider: provider as ObserverProvider, model }
}

export function describeInput(input: ObserverSettingsInput): string {
  if (!input.enabled) return 'off (capture only)'
  const save = input.schedule === 'save' ? ', save mode' : ''
  if (presetOf(input) !== null) return `${observerLabel(input)}${save}`
  return `${input.provider}/${input.model}${input.endpoint === undefined ? '' : ` at ${input.endpoint}`}${save}`
}

/**
 * The address offered for an endpoint provider: this agent's saved one, then
 * another agent's, then (for an OpenAI-compatible server) the local LLM the
 * embeddings already use, then the usual local or regional one. The two
 * settings stay separate; this only saves typing the same address twice.
 */
export function defaultEndpoint(provider: EndpointProvider, host: string, saved?: ReadonlyMap<InstallHost, ObserverSettingsInput>, embeddingUrl?: string | null): string {
  const rows = [...(saved?.values() ?? [])].filter((row) => row.provider === provider && row.endpoint !== undefined)
  const own = rows.find((row) => row.host === host) ?? rows[0]
  if (own?.endpoint !== undefined) return own.endpoint
  if (provider === 'openai-compatible' && embeddingUrl !== undefined && embeddingUrl !== null) return embeddingUrl
  return provider === 'qwen-api' ? DASHSCOPE_DEFAULT_ENDPOINT : LOCAL_ENDPOINT
}

export { LOCAL_ENDPOINT }

const ENDPOINT_RULE: Readonly<Record<EndpointProvider, string>> = {
  'openai-compatible': 'https, or http on this machine',
  'qwen-api': 'an https DashScope URL',
}

export function endpointQuestion(provider: EndpointProvider, host: string, fallback: string): string {
  return `Endpoint for ${provider} on ${host} (${ENDPOINT_RULE[provider]}; Enter for ${fallback})`
}

/** Why the agent's own CLI cannot run its summaries, said before the question; null when it can. */
export function selfObserverNote(profile: AgentProfile): string | null {
  const login = profile.observerLogin
  return 'out' in login ? `${profile.name} cannot summarise through its own CLI: ${login.out}. Any provider below can.` : null
}

const UNCLEAN_MODEL = /[\p{Cc}\p{Cf}]/u
const MODEL_NAME_RULE = `a model name is at most ${MAX_MODEL_NAME_CHARS} characters and has no control characters`

/** The rule a model breaks for its provider, or null; only goose-cli has a format of its own. */
export function modelProblem(provider: ObserverProvider, model: string): string | null {
  if (model.length > MAX_MODEL_NAME_CHARS || UNCLEAN_MODEL.test(model)) return MODEL_NAME_RULE
  if (provider !== 'goose-cli') return null
  const parsed = parseGooseModel(model)
  return parsed.ok ? null : parsed.error
}

const OBSERVER_FLAGS = { model: '--observer', endpoint: '--observer-endpoint' }

/**
 * Puts --observer-endpoint on each --observer naming an endpoint provider.
 * Qwen without one takes the Singapore DashScope URL; the OpenAI-compatible
 * provider has no default, since only the user knows their server. `names` are
 * the two flags as errors call them; the fallback's pair follows the same rules.
 */
export function withObserverEndpoint(flags: readonly ObserverFlag[], endpoint: string | null, names: { model: string; endpoint: string } = OBSERVER_FLAGS): Parsed<ObserverFlag[]> {
  const out: ObserverFlag[] = []
  let used = false
  let sawLocal = false
  for (const flag of flags) {
    const problem = flag.off === true ? null : modelProblem(flag.provider, flag.model)
    if (problem !== null) return { ok: false, error: `${names.model} ${flag.host}=${flag.provider}:...: ${problem}` }
    if (flag.off === true || !isEndpointProvider(flag.provider)) {
      out.push(flag)
      continue
    }
    // `local:<model>` came with its own address, which the endpoint flag does not replace.
    if (flag.endpoint !== undefined) {
      sawLocal = true
      out.push(flag)
      continue
    }
    used = true
    const raw = endpoint ?? (flag.provider === 'qwen-api' ? DASHSCOPE_DEFAULT_ENDPOINT : null)
    if (raw === null) return { ok: false, error: `${names.model} ${flag.host}=${flag.provider}:... needs ${names.endpoint} <url>` }
    const checked = checkEndpoint(flag.provider, raw)
    if (!checked.ok) return { ok: false, error: `${names.endpoint}: ${checked.error}` }
    out.push({ ...flag, endpoint: checked.value })
  }
  if (endpoint !== null && !used && sawLocal) return { ok: false, error: `${names.endpoint} does not apply to local:<model>` }
  if (endpoint !== null && !used) return { ok: false, error: `${names.endpoint} is only for an ${names.model} naming ${ENDPOINT_PROVIDERS.join(' or ')}` }
  return { ok: true, value: out }
}

/**
 * The same agent with its observer off. The provider and model stay in the
 * row, so switching it back on (the dashboard, or a later install) returns to
 * what was chosen rather than to the built-in default.
 */
export function offInput(current: ObserverSettingsInput): ObserverSettingsInput {
  return { ...current, enabled: false }
}

/** The same agent in a mode: Off keeps the provider and model (offInput); Default or Save turns it on with that schedule. */
export function withMode(input: ObserverSettingsInput, mode: ObserverMode): ObserverSettingsInput {
  return mode === 'off' ? offInput(input) : { ...input, enabled: true, schedule: mode }
}

/**
 * A candidate put in a mode. A saved row the mode switches on or off (against
 * `saved`, the row as read) is a new choice, checked like one; a schedule
 * change alone runs the same model, so the saved row stays unchecked.
 */
export function candidateInMode(candidate: Candidate, mode: ObserverMode | undefined, saved: ObserverSettingsInput = candidate.input): Candidate {
  const input = mode === undefined ? candidate.input : withMode(candidate.input, mode)
  return { input, origin: candidate.origin === 'saved' && input.enabled !== saved.enabled ? 'flag' : candidate.origin }
}

/** What a flag names: a provider and model, or off, which keeps the agent's saved provider and model when it has one. */
export function flagInput(host: InstallHost, flag: ObserverFlag, saved?: ObserverSettingsInput): ObserverSettingsInput {
  return flag.off === true ? offInput(saved ?? settingsInputFor(host, flag.provider, flag.model)) : settingsInputFor(host, flag.provider, flag.model, flag.endpoint)
}

export interface Candidate {
  input: ObserverSettingsInput
  origin: ObserverChoice['origin']
}

/** Up to 20 names the CLI reports, as plain lines; or the error class when it cannot list. Names are never interpreted; a name with a control or format character (an escape, a bidi override, a zero-width) is dropped. */
export function showModels(env: InstallEnv, provider: CliLoginProvider, models: readonly string[] | { errorClass: string }): void {
  if ('errorClass' in models) {
    env.out(`model list unavailable (${models.errorClass}); type a model name`)
    return
  }
  const names = models.filter((name) => name.length > 0 && name.length <= MAX_MODEL_NAME_CHARS && !/[\p{Cc}\p{Cf}]/u.test(name)).slice(0, MAX_LISTED_MODELS)
  if (names.length === 0) {
    env.out(`${provider} reported no models; type a model name`)
    return
  }
  env.out(`${provider} models (first ${names.length}):`)
  for (const name of names) env.out(`  ${name}`)
}

export async function listModelsFor(env: InstallEnv, provider: CliLoginProvider): Promise<string[] | { errorClass: string }> {
  try {
    return await env.cliRunnerFor({ provider, model: '-', credentialRef: null, enabled: true, source: 'host' }).listModels()
  } catch (error: unknown) {
    return { errorClass: toObserverError(error).errorClass }
  }
}

/** What the model question adds for goose-cli, whose model names a goose provider. */
export const GOOSE_MODEL_HINT = 'as <goose provider>/<model> such as ollama/qwen2.5:7b'

/** The provider was named without a model: show that CLI's models where it can list them, then ask for the name. */
async function askModel(env: InstallEnv, host: InstallHost, provider: CliLoginProvider): Promise<string> {
  if (LISTING_PROVIDERS.includes(provider)) showModels(env, provider, await listModelsFor(env, provider))
  const hint = provider === 'goose-cli' ? `, ${GOOSE_MODEL_HINT}` : ''
  for (let attempt = 0; attempt < MAX_CHOICE_ATTEMPTS; attempt += 1) {
    const model = (await env.io.ask(`Model for ${provider} on ${host}${hint} > `)).trim()
    const problem = model === '' ? null : modelProblem(provider, model)
    if (problem !== null) env.out(problem)
    else if (model !== '') return model
  }
  throw new ChoiceError(`no model named for the ${host} observer`)
}

/** What a default that cannot run here says, on a row and as a line. */
export const pickAnother = (reason: string): string => `${reason}; pick another`

/** CLI providers that can list their models; goose has no command for it. */
export const LISTING_PROVIDERS: readonly CliLoginProvider[] = CLI_LOGIN_PROVIDERS.filter((provider) => provider !== 'goose-cli')

/** The plain question: the wizard's list as two lines, each provider that cannot run here with its reason. */
function candidateQuestion(host: InstallHost, fallback: ObserverSettingsInput, missing: MissingClis): string {
  const stale = missing.get(fallback.provider)
  const providers = [
    ...OBSERVER_PROVIDERS.map((provider) => (missing.has(provider) ? `${provider} (${missing.get(provider)})` : provider)),
    ...Object.entries(UNPROVEN_CLI_PROVIDERS).map(([provider, reason]) => `${provider} (${reason})`),
  ]
  const listing = LISTING_PROVIDERS.filter((provider) => !missing.has(provider))
  const bare = listing.length === 0 ? '' : ` (a bare ${listing.join(' or ')} lists that CLI's models)`
  return (
    `Observer for ${host}: default ${describeInput(fallback)}${stale === undefined ? '' : ` (${pickAnother(stale)})`}. Providers: ${providers.join(', ')}.\n` +
    `Free: local (Ollama on this machine) or openrouter-free (text goes to OpenRouter).\n` +
    `${stale === undefined ? 'Press Enter to keep the default, or type' : 'Type'} provider:model${bare}, or ${OFF_LABEL} > `
  )
}

export const OLLAMA_NOT_FOUND = 'Ollama not found; install it from ollama.com and run kinfold install again'
export const OLLAMA_NO_CHAT_MODELS = 'Ollama has no chat models; run ollama pull qwen2.5:7b and run kinfold install again'
const FREE_ID_RULE = 'a free OpenRouter model id ends in :free'

/** Why a typed OpenRouter free model id cannot be taken, or null. */
export function freeModelProblem(id: string): string | null {
  return id.trim().endsWith(FREE_SUFFIX) ? modelProblem('openrouter', id.trim()) : FREE_ID_RULE
}

/** The saved model of this agent when it already is the given preset, so Enter keeps it. */
function savedModelOf(options: ChoiceOptions, host: InstallHost, preset: 'local-ollama' | 'openrouter-free'): string | undefined {
  const row = options.saved?.get(host)
  return row !== undefined && presetOf(row) === preset ? row.model : undefined
}

/** A bare `local`: show what Ollama has, then ask which; null when Ollama has nothing to offer (said, and the provider question comes again). */
export async function askLocalModel(env: InstallEnv, host: InstallHost, options: ChoiceOptions): Promise<string | null> {
  const listed = await listOllamaModels(env.fetch, LOCAL_ENDPOINT)
  if (!listed.ok) {
    env.out(OLLAMA_NOT_FOUND)
    return null
  }
  if (listed.models.length === 0) {
    env.out(OLLAMA_NO_CHAT_MODELS)
    return null
  }
  const shown = listed.models.slice(0, MAX_LISTED_MODELS)
  env.out(`Ollama models (first ${shown.length}):`)
  for (const model of shown) env.out(`  ${model.name}${model.sizeBytes === null ? '' : `  ${formatSize(model.sizeBytes)}`}`)
  const suggested = suggestedLocalModel(listed.models, savedModelOf(options, host, 'local-ollama'))!
  const name = options.agentName?.(host) ?? host
  for (let attempt = 0; attempt < MAX_CHOICE_ATTEMPTS; attempt += 1) {
    const answer = (await env.io.ask(`Local model for ${name} (Enter for ${suggested}) > `)).trim()
    const model = answer === '' ? suggested : answer
    const problem = modelProblem('openai-compatible', model)
    if (problem === null) return model
    env.out(problem)
  }
  throw new ChoiceError(`no local model named for the ${host} observer`)
}

/** A bare `openrouter-free`: show the current free ids where they can be read, then ask for one ending :free. */
export async function askFreeModel(env: InstallEnv, host: InstallHost, options: ChoiceOptions): Promise<string> {
  const listed = await listOpenRouterFreeModels(env.fetch)
  let suggested = OPENROUTER_FREE_DEFAULT_MODEL
  if (listed.ok && listed.models.length > 0) {
    const shown = listed.models.slice(0, MAX_LISTED_MODELS)
    env.out(`OpenRouter free models (first ${shown.length}):`)
    for (const id of shown) env.out(`  ${id}`)
    suggested = suggestedFreeModel(listed.models)
  } else env.out('free model list unavailable; type a model id')
  const saved = savedModelOf(options, host, 'openrouter-free')
  if (saved !== undefined && (!listed.ok || listed.models.includes(saved))) suggested = saved
  const name = options.agentName?.(host) ?? host
  for (let attempt = 0; attempt < MAX_CHOICE_ATTEMPTS; attempt += 1) {
    const answer = (await env.io.ask(`OpenRouter free model for ${name} (Enter for ${suggested}) > `)).trim()
    const id = answer === '' ? suggested : answer
    const problem = freeModelProblem(id)
    if (problem === null) return id
    env.out(problem)
  }
  throw new ChoiceError(`no free model named for the ${host} observer`)
}

/** The address for an endpoint provider, asked until it passes the rules. */
export async function askEndpoint(env: InstallEnv, host: InstallHost, provider: EndpointProvider, options: ChoiceOptions): Promise<string> {
  const fallback = defaultEndpoint(provider, host, options.saved)
  for (let attempt = 0; attempt < MAX_CHOICE_ATTEMPTS; attempt += 1) {
    const answer = (await env.io.ask(`${endpointQuestion(provider, host, fallback)} > `)).trim()
    const checked = checkEndpoint(provider, answer === '' ? fallback : answer)
    if (checked.ok) return checked.value
    env.out(checked.error)
  }
  throw new ChoiceError(`no valid endpoint for the ${host} observer`)
}

/** The unproven provider an answer names, as "auggie-cli" or "auggie-cli:model". */
function unprovenNamed(answer: string): string | null {
  const name = answer.split(':')[0]!.trim()
  return Object.hasOwn(UNPROVEN_CLI_PROVIDERS, name) ? name : null
}

function parseMode(answer: string): ObserverMode | null {
  const mode = answer.trim().toLowerCase()
  return MODE_CHOICES.find((choice) => choice.value === mode)?.value ?? null
}

/** The plain mode question, asked before the provider; Enter keeps what the agent has now. */
async function askMode(env: InstallEnv, host: InstallHost, current: ObserverSettingsInput, name: string): Promise<ObserverMode> {
  const now = observerMode(current)
  for (let attempt = 0; attempt < MAX_CHOICE_ATTEMPTS; attempt += 1) {
    const answer = (await env.io.ask(`Summaries for ${name}: default, save or off (Enter for ${now}) > `)).trim()
    if (answer === '') return now
    const mode = parseMode(answer)
    if (mode !== null) return mode
    env.out('"default", "save" or "off" expected')
  }
  throw new ChoiceError(`no valid summary mode for ${host}`)
}

async function promptCandidate(env: InstallEnv, host: InstallHost, options: ChoiceOptions, flagged?: ObserverMode): Promise<Candidate> {
  const fallback = defaultInput(host)
  const saved = options.saved?.get(host)
  const mode = flagged ?? (await askMode(env, host, saved ?? fallback, options.agentName?.(host) ?? host))
  if (mode === 'off') return { input: offInput(saved ?? fallback), origin: 'prompt' }
  const candidate = await promptProvider(env, host, options, fallback)
  // "off" typed at the provider question still means off.
  return candidate.input.enabled ? { ...candidate, input: withMode(candidate.input, mode) } : candidate
}

async function promptProvider(env: InstallEnv, host: InstallHost, options: ChoiceOptions, fallback: ObserverSettingsInput): Promise<Candidate> {
  const missing: MissingClis = (await options.missingClis?.()) ?? new Map()
  const stale = missing.get(fallback.provider)
  const note = options.observerNote?.(host) ?? null
  if (note !== null) env.out(note)
  for (let attempt = 0; attempt < MAX_CHOICE_ATTEMPTS; attempt += 1) {
    const answer = (await env.io.ask(candidateQuestion(host, fallback, missing))).trim()
    if (answer === '' && stale === undefined) return { input: fallback, origin: 'default' }
    if (answer.toLowerCase() === 'off') return { input: offInput(options.saved?.get(host) ?? fallback), origin: 'prompt' }
    if (answer.toLowerCase() === 'local') {
      const model = await askLocalModel(env, host, options)
      if (model !== null) return { input: settingsInputFor(host, 'openai-compatible', model, LOCAL_ENDPOINT), origin: 'prompt' }
      continue
    }
    if (answer.toLowerCase() === 'openrouter-free') return { input: settingsInputFor(host, 'openrouter', await askFreeModel(env, host, options)), origin: 'prompt' }
    if (answer.startsWith(FREE_ALIAS) && parseProviderModel(answer) === null) {
      env.out(FREE_ID_RULE)
      continue
    }
    const parsed = parseProviderModel(answer)
    const named = parsed?.provider ?? (isCliLoginProvider(answer) ? answer : null)
    const reason = named === null ? undefined : missing.get(named)
    const unproven = unprovenNamed(answer)
    const problem = parsed === null ? null : modelProblem(parsed.provider, parsed.model)
    if (answer === '' && stale !== undefined) env.out(pickAnother(stale))
    else if (unproven !== null) env.out(`${unproven} cannot be picked: ${UNPROVEN_CLI_PROVIDERS[unproven]}`)
    else if (named !== null && reason !== undefined) env.out(`${named} cannot be picked: ${reason}`)
    else if (problem !== null) env.out(problem)
    else if (parsed?.endpoint !== undefined) return { input: settingsInputFor(host, parsed.provider, parsed.model, parsed.endpoint), origin: 'prompt' }
    else if (parsed !== null && isEndpointProvider(parsed.provider)) {
      return { input: settingsInputFor(host, parsed.provider, parsed.model, await askEndpoint(env, host, parsed.provider, options)), origin: 'prompt' }
    } else if (parsed !== null) return { input: settingsInputFor(host, parsed.provider, parsed.model), origin: 'prompt' }
    else if (isCliLoginProvider(answer)) return { input: settingsInputFor(host, answer, await askModel(env, host, answer)), origin: 'prompt' }
    else env.out(`"provider:model", "local", "openrouter-free" or "off" expected, with provider one of ${OBSERVER_PROVIDERS.join(', ')}`)
  }
  throw new ChoiceError(`no valid observer choice for ${host}`)
}

/** `answered`: the mode the person already gave at an earlier try, so a failed check asks only for another provider. */
async function pickCandidate(env: InstallEnv, host: InstallHost, options: ChoiceOptions, retry: boolean, answered?: ObserverMode): Promise<Candidate> {
  const flag = options.flags.find((entry) => entry.host === host)
  const mode = options.modes?.find((entry) => entry.host === host)?.mode ?? answered
  const saved = options.saved?.get(host)
  const moded = (candidate: Candidate): Candidate => candidateInMode(candidate, mode)
  if (!retry && flag !== undefined) return moded({ input: flagInput(host, flag, saved), origin: 'flag' })
  if (!retry && options.yes && saved !== undefined) return moded({ input: saved, origin: 'saved' })
  if (!retry && options.yes) return moded({ input: defaultInput(host), origin: 'default' })
  if (!retry && mode === 'off') return moded({ input: saved ?? defaultInput(host), origin: saved === undefined ? 'default' : 'saved' })
  if (env.io.interactive && !options.yes) return promptCandidate(env, host, options, mode)
  throw new ChoiceError(`cannot ask about the ${host} observer without a TTY; pass --yes or --observer ${host}=<provider>:<model>`)
}

type CredentialState = { kind: 'none' } | { kind: 'stored'; label: string } | { kind: 'entered'; value: string; label: string } | { kind: 'dry-run'; label: string }

export interface CredentialSession {
  entered: Map<string, string>
  stdinUsed: boolean
  /** The claude-cli token question was asked this run; it is asked once, whichever agents use claude-cli. */
  tokenAsked: boolean
}

/** The Keychain keeps today's wording; any other store names its own place. */
function promptPlace(store: KeyStore): string {
  return store.kind === 'keychain' ? 'the macOS Keychain' : store.place
}

async function readCredentialValue(env: InstallEnv, store: KeyStore, ref: string, options: ChoiceOptions, session: CredentialSession): Promise<string> {
  let value: string
  if (options.credentialStdin) {
    if (session.stdinUsed) throw new ChoiceError(`stdin was already read; cannot read another key for ${ref}`)
    session.stdinUsed = true
    value = await env.io.readStdin()
  } else if (options.yes) {
    // --yes never asks, even on a terminal: a child `install --yes` must not stop at a question.
    throw new ChoiceError(`the ${ref} key is not in the ${store.label} and --yes asks nothing; pass --credential-stdin`)
  } else if (env.io.interactive) {
    value = await env.io.askSecret(`Key for ${ref} (stored in ${promptPlace(store)}, not shown) > `)
  } else {
    throw new ChoiceError(`the ${ref} key is not in the ${store.label} and there is no TTY to ask; pass --credential-stdin`)
  }
  const trimmed = value.replace(/[\r\n]+$/, '').trim()
  try {
    assertStorableValue(trimmed)
  } catch (error: unknown) {
    throw new ChoiceError(error instanceof Error ? error.message : 'credential refused')
  }
  return trimmed
}

async function resolveCredential(env: InstallEnv, input: ObserverSettingsInput, options: ChoiceOptions, session: CredentialSession): Promise<CredentialState> {
  const ref = credentialRefFor(asSettings(input))
  if (ref === null) return { kind: 'none' }
  if (isSystemCredentialRef(ref)) throw new ChoiceError(`${ref} is a key Kinfold keeps for itself; choose another credential ref`)
  const store = keyStoreOf(env)
  if (store === null) throw new ChoiceError(`${input.provider} needs a key, and storing keys needs the macOS Keychain; ${env.platform} is not supported yet`)
  const label = store.label
  const known = session.entered.get(ref)
  if (known !== undefined) return { kind: 'entered', value: known, label }
  if (store.exists(ref) && !options.replaceCredential) return { kind: 'stored', label }
  if (options.dryRun) return { kind: 'dry-run', label }
  const value = await readCredentialValue(env, store, ref, options, session)
  session.entered.set(ref, value)
  return { kind: 'entered', value, label }
}

function credentialNote(state: CredentialState, ref: string | null): string {
  if (state.kind === 'none' || ref === null) return 'no key needed'
  if (state.kind === 'stored') return `${state.label} entry ${ref} present`
  if (state.kind === 'dry-run') return `${state.label} entry ${ref} missing or replaced: would ask for it (no echo) and store it`
  return `new key for ${ref} will be stored in the ${state.label}`
}

function checkCredentials(env: InstallEnv, session: CredentialSession): CredentialProvider {
  // Opened only when a stored key is asked for, so a check that needs none never touches the store.
  const stored = (): CredentialProvider => {
    const store = keyStoreOf(env)
    return store === null ? NO_CREDENTIALS : credentialProviderOf(store)
  }
  return { get: (ref) => session.entered.get(ref) ?? stored().get(ref) }
}

/** ok, or the ObserverError class; never the reply or the payload. */
export async function runCheck(env: InstallEnv, input: ObserverSettingsInput, credentials: CredentialProvider): Promise<{ ok: true } | { ok: false; errorClass: string }> {
  try {
    // A CLI login observer gets the plain check and then the planted-instruction test in one pass.
    if (isCliLoginProvider(input.provider)) return await runPlantedCheck(env.cliRunnerFor(asSettings(input)))
    await env.runnerFor(asSettings(input), credentials).run(CHECK_PROMPT)
    return { ok: true }
  } catch (error: unknown) {
    return { ok: false, errorClass: toObserverError(error).errorClass }
  }
}

export function newCredentialSession(): CredentialSession {
  return { entered: new Map(), stdinUsed: false, tokenAsked: false }
}

const LOGIN_ERRORS: ReadonlySet<string> = new Set(['auth_expired', 'not_logged_in'])

type TokenState = { kind: 'none' } | { kind: 'stored'; label: string } | { kind: 'entered'; value: string; label: string }

const TOKEN_QUESTION = (place: string): string =>
  `Long-lived token for Claude Code summaries, from \`claude setup-token\` (stored in ${place}, not shown; Enter to use the claude CLI's own login) > `

function storableToken(value: string): string {
  const trimmed = value.replace(/[\r\n]+$/, '').trim()
  try {
    assertStorableValue(trimmed)
  } catch {
    throw new ChoiceError('the claude-cli token must be 1 to 512 printable characters without spaces or quotes')
  }
  return trimmed
}

/**
 * The claude-cli observer's optional long-lived token. Without one it runs on
 * the CLI's own login, which another Claude Code session can refresh out from
 * under it; a token from `claude setup-token` lasts a year. Read from stdin
 * under --observer-token-stdin, else asked once (masked) on a terminal when
 * none is stored. The value goes to the key store only.
 */
async function resolveToken(env: InstallEnv, options: ChoiceOptions, session: CredentialSession, offer: boolean): Promise<TokenState> {
  const store = keyStoreOf(env)
  if (store === null) {
    if (options.observerTokenStdin === true) throw new ChoiceError(`storing the claude-cli token needs a key store, and ${env.platform} has none here`)
    return { kind: 'none' }
  }
  const known = session.entered.get(CLAUDE_TOKEN_REF)
  if (known !== undefined) return { kind: 'entered', value: known, label: store.label }
  if (options.observerTokenStdin === true) {
    if (session.stdinUsed) throw new ChoiceError('stdin was already read for a key; pass the claude-cli token in a run of its own with --observer-token-stdin')
    session.stdinUsed = true
    const value = storableToken(await env.io.readStdin())
    session.entered.set(CLAUDE_TOKEN_REF, value)
    return { kind: 'entered', value, label: store.label }
  }
  if (store.exists(CLAUDE_TOKEN_REF)) return { kind: 'stored', label: store.label }
  // Asked only where it helps: a login that works needs no token, and most machines have one login.
  if (!offer || !env.io.interactive || options.yes || options.dryRun || session.tokenAsked) return { kind: 'none' }
  session.tokenAsked = true
  const answer = await env.io.askSecret(TOKEN_QUESTION(promptPlace(store)))
  if (answer.trim() === '') return { kind: 'none' }
  const value = storableToken(answer)
  session.entered.set(CLAUDE_TOKEN_REF, value)
  return { kind: 'entered', value, label: store.label }
}

/** Null: no token, and the note stays the key note ("no key needed"). */
function tokenNote(state: TokenState): string | null {
  if (state.kind === 'stored') return `${state.label} long-lived token present (claude-cli uses it)`
  if (state.kind === 'entered') return `long-lived token for claude-cli will be stored in the ${state.label}`
  return null
}

/** The check ran and the provider did not pass it; only the error class, never the reply. */
export interface CheckFailure {
  failed: string
}

/** One candidate through the credential step and the test. A failure is reported and returned so the caller can ask again. */
export async function chooseObserverWith(
  env: InstallEnv,
  host: InstallHost,
  candidate: Candidate,
  options: ChoiceOptions,
  session: CredentialSession = newCredentialSession(),
): Promise<ObserverChoice | CheckFailure> {
  // Off runs no model, so there is no key to ask for and nothing to test. A row already saved as off and kept is unchanged like any other.
  if (!candidate.input.enabled && candidate.origin !== 'saved') {
    return { ...candidate, credential: null, credentialNote: 'no key needed while off', check: options.dryRun ? 'not run (dry run)' : 'not run (observer off)' }
  }
  const ref = credentialRefFor(asSettings(candidate.input))
  const state = await resolveCredential(env, candidate.input, options, session)
  const keyed = { ...candidate, credential: state.kind === 'entered' && ref !== null ? { ref, value: state.value } : null, credentialNote: credentialNote(state, ref) }
  // claude-cli takes no key; its optional token rides in the same place, so the plan stores it the same way.
  const token = candidate.input.provider === 'claude-cli' ? await resolveToken(env, options, session, options.offerClaudeToken === true) : null
  const base = token === null ? keyed : { ...keyed, credential: token.kind === 'entered' ? { ref: CLAUDE_TOKEN_REF, value: token.value } : null, credentialNote: tokenNote(token) ?? keyed.credentialNote }
  if (options.dryRun) return { ...base, check: 'not run (dry run)' }
  // A row that was already saved and is kept as it is was tested when it was chosen.
  if (candidate.origin === 'saved') return { ...base, check: 'unchanged' }
  if (options.skipCheck) return { ...base, check: 'skipped' }
  const result = await runCheck(env, candidate.input, checkCredentials(env, session))
  if (result.ok) return { ...base, check: 'ok' }
  // A claude-cli login that failed the check: a token from `claude setup-token` is the other way in, so it is offered before another observer.
  const failedLine = `observer check for ${host} (${describeInput(candidate.input)}) failed: ${result.errorClass}`
  let said = false
  if (token?.kind === 'none' && LOGIN_ERRORS.has(result.errorClass) && env.io.interactive && !options.yes && !session.tokenAsked && keyStoreOf(env)?.exists(CLAUDE_TOKEN_REF) === false) {
    env.out(failedLine)
    said = true
    const offered = await resolveToken(env, options, session, true)
    if (offered.kind === 'entered') {
      const again = await runCheck(env, candidate.input, checkCredentials(env, session))
      const withToken = { ...base, credential: { ref: CLAUDE_TOKEN_REF, value: offered.value }, credentialNote: tokenNote(offered) ?? base.credentialNote }
      if (again.ok) return { ...withToken, check: 'ok' }
      session.entered.delete(CLAUDE_TOKEN_REF)
      env.out(`observer check for ${host} (${describeInput(candidate.input)}) with the token failed: ${again.errorClass}`)
      return { failed: again.errorClass }
    }
  }
  if (!said) env.out(failedLine)
  if (ref !== null) session.entered.delete(ref)
  // A token typed at the prompt that did not work is asked for again with the next choice.
  if (token?.kind === 'entered' && options.observerTokenStdin !== true) {
    session.entered.delete(CLAUDE_TOKEN_REF)
    session.tokenAsked = false
  }
  return { failed: result.errorClass }
}

async function chooseOne(env: InstallEnv, host: InstallHost, options: ChoiceOptions, session: CredentialSession): Promise<ObserverChoice> {
  let answered: ObserverMode | undefined
  for (let attempt = 0; attempt < MAX_CHOICE_ATTEMPTS; attempt += 1) {
    const candidate = await pickCandidate(env, host, options, attempt > 0, answered)
    const result = await chooseObserverWith(env, host, candidate, options, session)
    if (!('failed' in result)) {
      // An agent --observer answered is asked nothing more, unless its own fallback flag fails the check.
      const asks = env.io.interactive && !options.yes && (result.origin !== 'flag' || options.fallbacks?.some((flag) => flag.host === host) === true)
      return withFallback(env, result, options, session, asks ? plainFallbackAsker(env, options) : null)
    }
    if (options.yes || !env.io.interactive) throw new ChoiceError(`observer check for ${host} failed: ${result.failed}`)
    // Only an --observer flag skips the mode question; any other pick carries the mode that was answered.
    if (candidate.origin !== 'flag') answered = observerMode(candidate.input)
  }
  throw new ChoiceError(`no working observer for ${host} after ${MAX_CHOICE_ATTEMPTS} tries`)
}

export async function chooseObservers(env: InstallEnv, hosts: readonly InstallHost[], options: ChoiceOptions): Promise<ObserverChoice[]> {
  const session = newCredentialSession()
  const choices: ObserverChoice[] = []
  for (const host of hosts) choices.push(await chooseOne(env, host, options, session))
  settlePipedInput(env, options, session, choices)
  return choices
}

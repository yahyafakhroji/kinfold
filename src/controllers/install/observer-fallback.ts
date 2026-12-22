// The per-host fallback: the model that writes an agent's summaries while its
// main model is out of usage. It is settled after the main model, from
// --observer-fallback, a question, or the saved one, and a new one goes
// through the same credential step and check as a main model. Default: none.

import type { Parsed } from '../../resources/context/types'
import { isLoopbackEndpoint } from '../../resources/observer/endpoint'
import { LOCAL_ENDPOINT, observerLabel } from '../../resources/observer/free-models'
import { SAME_SERVICE_FALLBACK, isEndpointProvider, sameService } from '../../resources/observer/settings'
import { OBSERVER_PROVIDERS, type ObserverFallback, type ObserverProvider } from '../../resources/observer/types'
import type { ObserverSettingsInput } from '../../resources/store/observer-settings-store'
import { type InstallEnv, noticeOf } from '../../resources/install-plan/env'
import type { InstallHost } from './detect'
import {
  ChoiceError,
  type ChoiceOptions,
  type CredentialSession,
  FREE_ALIAS,
  MAX_CHOICE_ATTEMPTS,
  type ObserverChoice,
  askEndpoint,
  askFreeModel,
  askLocalModel,
  chooseObserverWith,
  freeModelProblem,
  modelProblem,
  parseProviderModel,
  settingsInputFor,
  withObserverEndpoint,
} from './observer-choice'

/** `--observer-fallback <host>=...`; null for none. */
export interface FallbackFlag {
  host: InstallHost
  fallback: ObserverFallback | null
}

/** Asks which fallback the agent gets. `saved` is the one it has, when that still fits the main model; origin 'saved' keeps it untested. */
export type AskFallback = (choice: ObserverChoice, saved: ObserverFallback | null) => Promise<{ fallback: ObserverFallback | null; origin: 'prompt' | 'saved' }>

/** Whether a fallback could ever run: not while the agent is off, nor for a server on this machine, which has no usage limit. */
export function wantsFallback(input: ObserverSettingsInput): boolean {
  if (!input.enabled) return false
  return !(input.provider === 'openai-compatible' && input.endpoint !== undefined && isLoopbackEndpoint(input.endpoint))
}

export function fallbackText(input: ObserverSettingsInput): string {
  return input.enabled && input.fallback ? `; falls back to ${observerLabel(input.fallback)}` : ''
}

/** The providers a row can run on: its main model's and its fallback's. */
export function providersOf(input: ObserverSettingsInput): ObserverProvider[] {
  return input.fallback ? [input.provider, input.fallback.provider] : [input.provider]
}

/** Whether saving `input` leaves `saved` as it is; an input naming no fallback keeps the saved one. */
export function sameFallback(saved: ObserverFallback | null | undefined, input: ObserverFallback | null | undefined): boolean {
  const key = (fallback: ObserverFallback | null): string => JSON.stringify(fallback === null ? null : [fallback.provider, fallback.model, fallback.credentialRef, fallback.endpoint ?? null])
  return input === undefined || key(saved ?? null) === key(input)
}

function toFallback({ provider, model, credentialRef, endpoint }: ObserverSettingsInput): ObserverFallback {
  return { provider, model, credentialRef, ...(endpoint === undefined ? {} : { endpoint }) }
}

/** A fallback as flags and answers name it, with the key name setup gives that provider. */
export function fallbackFor(host: string, provider: ObserverProvider, model: string, endpoint?: string): ObserverFallback {
  return toFallback(settingsInputFor(host, provider, model, endpoint))
}

/** Puts --observer-fallback-endpoint on each fallback naming an endpoint provider, under withObserverEndpoint's rules. */
export function withFallbackEndpoint(flags: readonly FallbackFlag[], endpoint: string | null): Parsed<FallbackFlag[]> {
  const named = flags.flatMap(({ host, fallback }) => (fallback === null ? [] : [{ host, ...fallback }]))
  const placed = withObserverEndpoint(named, endpoint, { model: '--observer-fallback', endpoint: '--observer-fallback-endpoint' })
  if (!placed.ok) return placed
  const byHost = new Map(placed.value.map((flag) => [flag.host, fallbackFor(flag.host, flag.provider, flag.model, flag.endpoint)]))
  return { ok: true, value: flags.map(({ host }) => ({ host, fallback: byHost.get(host) ?? null })) }
}

/** What an answer names before its model is asked for; undefined when it names nothing known. */
function answeredProvider(answer: string): ObserverProvider | undefined {
  if (answer === 'local') return 'openai-compatible'
  if (answer === 'openrouter-free') return 'openrouter'
  return parseProviderModel(answer)?.provider
}

/** One typed answer as a fallback, or null when it cannot be used, which is said. */
async function readAnswer(env: InstallEnv, choice: ObserverChoice, answer: string, options: ChoiceOptions): Promise<ObserverFallback | null> {
  const host = choice.input.host as InstallHost
  const word = answer.toLowerCase()
  const named = word === 'local' || word === 'openrouter-free' ? word : answer
  const refuse = (problem: string): null => (env.out(problem), null)
  const provider = answeredProvider(named)
  if (provider === undefined) {
    const freeProblem = answer.startsWith(FREE_ALIAS) ? freeModelProblem(answer.slice(FREE_ALIAS.length)) : null
    return refuse(freeProblem ?? `"wait", "local", "openrouter-free" or "provider:model" expected, with provider one of ${OBSERVER_PROVIDERS.join(', ')}`)
  }
  if (sameService(choice.input, { provider })) return refuse(SAME_SERVICE_FALLBACK)
  const missing = (await options.missingClis?.())?.get(provider)
  if (missing !== undefined) return refuse(`${provider} cannot be picked: ${missing}`)
  if (named === 'local') {
    const model = await askLocalModel(env, host, options)
    return model === null ? null : fallbackFor(host, provider, model, LOCAL_ENDPOINT)
  }
  const parsed = parseProviderModel(named)
  if (parsed === null) return fallbackFor(host, provider, await askFreeModel(env, host, options))
  const problem = modelProblem(provider, parsed.model)
  if (problem !== null) return refuse(problem)
  const endpoint = parsed.endpoint ?? (isEndpointProvider(provider) ? await askEndpoint(env, host, provider, options) : undefined)
  return fallbackFor(host, provider, parsed.model, endpoint)
}

/** The plain question, asked until an answer can be used; Enter keeps the saved fallback, or waits. */
export function plainFallbackAsker(env: InstallEnv, options: ChoiceOptions): AskFallback {
  return async (choice, saved) => {
    const host = choice.input.host as InstallHost
    // The model and address questions suggest what the agent's saved row holds, which here is its fallback.
    const aware: ChoiceOptions = saved === null ? options : { ...options, saved: new Map([...(options.saved ?? []), [host, { host, enabled: true, ...saved }]]) }
    const question = `When ${choice.input.provider}/${choice.input.model} is out of usage, ${options.agentName?.(host) ?? host}: wait, local, openrouter-free or provider:model (Enter for ${saved === null ? 'wait' : observerLabel(saved)}) > `
    for (let attempt = 0; attempt < MAX_CHOICE_ATTEMPTS; attempt += 1) {
      const answer = (await env.io.ask(question)).trim()
      if (answer === '') return { fallback: saved, origin: 'saved' }
      if (answer.toLowerCase() === 'wait') return { fallback: null, origin: 'prompt' }
      const fallback = await readAnswer(env, choice, answer, aware)
      if (fallback !== null) return { fallback, origin: 'prompt' }
    }
    throw new ChoiceError(`no valid fallback choice for ${host}`)
  }
}

function savedFallback(env: InstallEnv, choice: ObserverChoice, options: ChoiceOptions, flagged: boolean): ObserverFallback | null {
  const host = choice.input.host as InstallHost
  const saved = options.saved?.get(host)?.fallback ?? null
  if (saved === null || !sameService(choice.input, saved)) return saved
  if (!flagged) noticeOf(env)(`fallback for ${host} removed: it uses the same service as the new model`)
  return null
}

/**
 * The choice with its fallback settled: the flag's, else the one `ask` gives,
 * else the saved one. A new fallback that fails its check is asked for again,
 * never the main model; with no one to ask, it ends the install. Off runs no
 * model, so its fallback is saved untested.
 */
export async function withFallback(env: InstallEnv, choice: ObserverChoice, options: ChoiceOptions, session: CredentialSession, ask: AskFallback | null): Promise<ObserverChoice> {
  const host = choice.input.host as InstallHost
  const flag = options.fallbacks?.find((entry) => entry.host === host)
  const saved = savedFallback(env, choice, options, flag !== undefined)
  const asker = wantsFallback(choice.input) || (flag !== undefined && choice.input.enabled) ? ask : null
  const settled = (fallback: ObserverFallback | null): ObserverChoice => ({ ...choice, input: { ...choice.input, fallback }, fallbackCredential: null })
  for (let attempt = 0; attempt < MAX_CHOICE_ATTEMPTS; attempt += 1) {
    const picked = attempt === 0 && flag !== undefined ? { fallback: flag.fallback, origin: 'flag' as const }
      : asker !== null ? await asker(choice, saved)
      : { fallback: saved, origin: 'saved' as const }
    if (picked.fallback === null) return settled(null)
    if (sameService(choice.input, picked.fallback)) {
      if (asker === null) throw new ChoiceError(SAME_SERVICE_FALLBACK)
      env.out(SAME_SERVICE_FALLBACK)
      continue
    }
    if (!choice.input.enabled) return settled(picked.fallback)
    const result = await chooseObserverWith(env, host, { input: { host, enabled: true, ...picked.fallback }, origin: picked.origin }, options, session)
    if (!('failed' in result)) return { ...settled(picked.fallback), fallbackCredential: result.credential, credentialNote: `${choice.credentialNote}; fallback: ${result.credentialNote}` }
    if (asker === null) throw new ChoiceError(`fallback check for ${host} failed: ${result.failed}`)
  }
  throw new ChoiceError(`no working fallback for ${host} after ${MAX_CHOICE_ATTEMPTS} tries`)
}

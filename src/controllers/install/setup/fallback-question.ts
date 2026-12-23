// The wizard's fallback question: what an agent does while its main model is
// out of usage. withFallback decides when it is asked and checks the answer.

import { LOCAL_ENDPOINT, PRESET_LABELS, observerLabel } from '../../../resources/observer/free-models'
import { isEndpointProvider, sameService } from '../../../resources/observer/settings'
import { OBSERVER_PROVIDERS, type ObserverFallback, type ObserverProvider } from '../../../resources/observer/types'
import type { InstallEnv } from '../../../resources/install-plan/env'
import type { Choice, Prompts } from '../../../resources/install-plan/ports'
import type { InstallHost } from '../detect'
import { type Candidate, ChoiceError, type ChoiceOptions, type ObserverChoice, pickAnother } from '../observer-choice'
import type { MissingClis } from '../observer-clis'
import { type AskFallback, fallbackFor } from '../observer-fallback'
import { type FreeLists, type OllamaListing, askFreeModel, askLocalModel, localChoice, localSuggestion } from './free-choices'
import { askEndpoint, askModel, providerChoice } from './provider-questions'

type FallbackPick = 'keep' | 'wait' | 'local' | 'openrouter-free' | 'another'

/** What the question works from; the CLIs and the lists are looked for only when a row needs them. */
export interface FallbackContext {
  env: InstallEnv
  /** The agent's name as the wizard shows it. */
  name: string
  clis: () => Promise<MissingClis>
  lists: FreeLists
  saved: ChoiceOptions['saved']
  embeddingUrl: ChoiceOptions['embeddingUrl']
  /** The agent may have a saved fallback that could not be read. */
  unread: boolean
}

const SAME_SERVICE = 'same service as the main model'

function localRow(choice: ObserverChoice, ollama: OllamaListing, current: Candidate): Choice<FallbackPick> {
  const row = { value: 'local' as const, label: 'Uses Local model' }
  const closed = sameService(choice.input, { provider: 'openai-compatible' }) ? SAME_SERVICE : localChoice(ollama).disabled
  if (closed !== undefined) return { ...row, disabled: closed }
  const suggested = ollama.ok ? localSuggestion(ollama.models, current) : ''
  return { ...row, label: `${row.label} (${suggested})`, hint: 'free, on this machine' }
}

/** The saved fallback's row, with a caution when its CLI is gone; one that could not be read is offered unnamed. */
async function keepRows(saved: ObserverFallback | null, context: FallbackContext): Promise<Choice<FallbackPick>[]> {
  if (saved === null) return context.unread ? [{ value: 'keep', label: 'Keeps the saved fallback, if there is one', hint: 'could not be read' }] : []
  const stale = (await context.clis()).get(saved.provider)
  return [{ value: 'keep', label: `Keeps ${observerLabel(saved)}`, hint: 'saved', ...(stale === undefined ? {} : { warn: pickAnother(stale) }) }]
}

function fallbackRows(choice: ObserverChoice, ollama: OllamaListing, current: Candidate): Choice<FallbackPick>[] {
  const free = { value: 'openrouter-free' as const, label: `Uses ${PRESET_LABELS['openrouter-free']}` }
  return [
    { value: 'wait', label: 'Waits for the reset', hint: 'summaries pause, nothing is lost, they resume after the reset' },
    localRow(choice, ollama, current),
    sameService(choice.input, { provider: 'openrouter' }) ? { ...free, disabled: SAME_SERVICE } : { ...free, hint: 'free, text goes to OpenRouter, free models may log it' },
    { value: 'another', label: 'Uses another model…' },
  ]
}

async function askAnother(ask: Prompts, choice: ObserverChoice, current: Candidate, context: FallbackContext): Promise<ObserverFallback> {
  const host = choice.input.host as InstallHost
  const missing = await context.clis()
  const rows = OBSERVER_PROVIDERS.map((provider) => providerChoice(provider, sameService(choice.input, { provider }) ? SAME_SERVICE : missing.get(provider)))
  const open = rows.filter((row) => row.disabled === undefined)
  const initial = open.find((row) => row.value === current.input.provider) ?? open[0]
  if (initial === undefined) throw new ChoiceError(`no other service can run a fallback for ${host}`)
  const provider: ObserverProvider = await ask.select(`Fallback service for ${context.name}:`, rows, initial.value)
  const model = await askModel(context.env, ask, host, provider, current)
  const endpoint = isEndpointProvider(provider) ? await askEndpoint(ask, host, provider, current, context.saved, context.embeddingUrl) : undefined
  return fallbackFor(host, provider, model, endpoint)
}

export function fallbackAsker(ask: Prompts, context: FallbackContext): AskFallback {
  return async (choice, saved) => {
    const host = choice.input.host as InstallHost
    // The model and address questions start on this; the main model never matches, since its service is closed here.
    const current: Candidate = { input: saved === null ? choice.input : { host, enabled: true, ...saved }, origin: 'saved' }
    const [kept, ollama] = await Promise.all([keepRows(saved, context), context.lists.ollama()])
    const question = `When ${choice.input.provider}:${choice.input.model} is out of usage, ${context.name}:`
    const picked = await ask.select(question, [...kept, ...fallbackRows(choice, ollama, current)], kept.length === 0 ? 'wait' : 'keep')
    // For one that could not be read `saved` is null, and withFallback then leaves the stored one alone.
    if (picked === 'keep') return { fallback: saved, origin: 'saved' }
    if (picked === 'wait') return { fallback: null, origin: 'prompt' }
    if (picked === 'local') {
      const model = await askLocalModel(ask, context.name, ollama.ok ? ollama.models : [], current)
      return { fallback: fallbackFor(host, 'openai-compatible', model, LOCAL_ENDPOINT), origin: 'prompt' }
    }
    if (picked === 'openrouter-free') {
      const model = await askFreeModel(ask, context.name, await context.lists.openRouter(), current)
      return { fallback: fallbackFor(host, 'openrouter', model), origin: 'prompt' }
    }
    return { fallback: await askAnother(ask, choice, current, context), origin: 'prompt' }
  }
}

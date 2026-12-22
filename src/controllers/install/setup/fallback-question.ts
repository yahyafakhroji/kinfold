// The wizard's fallback question: what an agent does while its main model is
// out of usage. withFallback decides when it is asked and checks the answer.

import { LOCAL_ENDPOINT, PRESET_LABELS, observerLabel } from '../../../resources/observer/free-models'
import { isEndpointProvider, sameService } from '../../../resources/observer/settings'
import { OBSERVER_PROVIDERS, type ObserverFallback, type ObserverProvider } from '../../../resources/observer/types'
import type { InstallEnv } from '../../../resources/install-plan/env'
import type { Choice, Prompts } from '../../../resources/install-plan/ports'
import type { InstallHost } from '../detect'
import { type Candidate, ChoiceError, type ChoiceOptions, type ObserverChoice } from '../observer-choice'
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
}

const SAME_SERVICE = 'same service as the main model'

function localRow(choice: ObserverChoice, ollama: OllamaListing, current: Candidate): Choice<FallbackPick> {
  const row = { value: 'local' as const, label: 'Uses Local model' }
  const closed = sameService(choice.input, { provider: 'openai-compatible' }) ? SAME_SERVICE : localChoice(ollama).disabled
  if (closed !== undefined) return { ...row, disabled: closed }
  const suggested = ollama.ok ? localSuggestion(ollama.models, current) : ''
  return { ...row, label: `${row.label} (${suggested})`, hint: 'free, on this machine' }
}

function fallbackRows(choice: ObserverChoice, saved: ObserverFallback | null, ollama: OllamaListing, current: Candidate): Choice<FallbackPick>[] {
  const free = { value: 'openrouter-free' as const, label: `Uses ${PRESET_LABELS['openrouter-free']}` }
  return [
    ...(saved === null ? [] : [{ value: 'keep' as const, label: `Keeps ${observerLabel(saved)}`, hint: 'saved' }]),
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
    const ollama = await context.lists.ollama()
    const question = `When ${choice.input.provider}:${choice.input.model} is out of usage, ${context.name}:`
    const picked = await ask.select(question, fallbackRows(choice, saved, ollama, current), saved === null ? 'wait' : 'keep')
    if (picked === 'keep') return { fallback: saved, origin: 'saved' }
    // With none shown this is also what Enter gives, so it counts as no change: one that could not be read stays stored.
    if (picked === 'wait') return { fallback: null, origin: saved === null ? 'saved' : 'prompt' }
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

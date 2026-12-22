// The questions that follow a picked provider in the wizard: its model, then
// its address where it takes one.

import { checkEndpoint } from '../../../resources/observer/endpoint'
import { defaultModelFor } from '../../../resources/observer/settings'
import { type EndpointProvider, type ObserverProvider, isCliLoginProvider } from '../../../resources/observer/types'
import type { InstallEnv } from '../../../resources/install-plan/env'
import type { Choice, Prompts } from '../../../resources/install-plan/ports'
import type { InstallHost } from '../detect'
import { type Candidate, ChoiceError, type ChoiceOptions, GOOSE_MODEL_HINT, defaultEndpoint, endpointQuestion, listModelsFor, modelProblem, showModels } from '../observer-choice'

/** What an API provider asks for, shown beside it; a CLI provider's row says only whether its CLI is here. */
const PROVIDER_HINTS: Readonly<Partial<Record<ObserverProvider, string>>> = {
  'anthropic-api': 'your Anthropic API key',
  'openai-api': 'your OpenAI API key',
  'gemini-api': 'your Google AI Studio key',
  'qwen-api': "your DashScope key and its region's address",
  'openai-compatible': 'any OpenAI-style server: Ollama, LM Studio, Groq, DeepSeek…',
}

/** A provider's row: closed with its reason, or open with what it asks for. */
export function providerChoice(provider: ObserverProvider, closed: string | undefined): Choice<ObserverProvider> {
  const hint = PROVIDER_HINTS[provider]
  if (closed !== undefined) return { value: provider, label: provider, disabled: closed }
  return hint === undefined ? { value: provider, label: provider } : { value: provider, label: provider, hint }
}

export async function askModel(env: InstallEnv, ask: Prompts, host: InstallHost, provider: ObserverProvider, current: Candidate): Promise<string> {
  // goose has no model list: its question says the format instead.
  if (isCliLoginProvider(provider) && provider !== 'goose-cli') showModels(env, provider, await listModelsFor(env, provider))
  const initial = current.input.provider === provider ? current.input.model : (defaultModelFor(provider) ?? '')
  const format = provider === 'goose-cli' ? `, ${GOOSE_MODEL_HINT}` : ''
  const check = (value: string): string | null => (value.trim() === '' ? 'a model name is needed' : modelProblem(provider, value.trim()))
  const model = await ask.text(`Model for ${provider} on ${host}${format}:`, initial, check)
  return model.trim()
}

export async function askEndpoint(ask: Prompts, host: InstallHost, provider: EndpointProvider, current: Candidate, saved: ChoiceOptions['saved'], embeddingUrl: ChoiceOptions['embeddingUrl']): Promise<string> {
  const fallback = current.input.provider === provider && current.input.endpoint !== undefined
    ? current.input.endpoint
    : defaultEndpoint(provider, host, saved, provider === 'openai-compatible' ? await embeddingUrl?.() : null)
  const check = (value: string): string | null => {
    const checked = checkEndpoint(provider, value.trim() === '' ? fallback : value)
    return checked.ok ? null : checked.error
  }
  const answer = await ask.text(`${endpointQuestion(provider, host, fallback)}:`, '', check)
  const checked = checkEndpoint(provider, answer.trim() === '' ? fallback : answer)
  if (!checked.ok) throw new ChoiceError(checked.error)
  return checked.value
}

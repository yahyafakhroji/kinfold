// The Free group of the observer question: Local model (Ollama) and OpenRouter
// free model, with the questions that follow each pick. The wizard draws the
// rows and asks; the lists are read through the install env, only when needed.

import { type LocalModel, OPENROUTER_FREE_DEFAULT_MODEL, PRESET_LABELS, formatSize, type listOllamaModels, type listOpenRouterFreeModels, presetOf, suggestedFreeModel, suggestedLocalModel } from '../../../resources/observer/free-models'
import type { Choice, Prompts } from '../../../resources/install-plan/ports'
import { type Candidate, MAX_LISTED_MODELS, OLLAMA_NOT_FOUND, OLLAMA_NO_CHAT_MODELS, freeModelProblem, modelProblem } from '../observer-choice'

/** The rows of the Free group, and the headings around it. */
export type FreePick = 'heading' | 'preset:local-ollama' | 'preset:openrouter-free'

const LOCAL_HINT = 'free, on this machine, nothing leaves it'
export const FREE_HINT = 'free, needs the OpenRouter key · text goes to OpenRouter, free models may log it'
/** The last row of the free model list; no OpenRouter free id can be this, since each ends in :free. */
export const ANOTHER_MODEL = 'another model'
export const ANOTHER_MODEL_LABEL = 'another model…'

export type OllamaListing = Awaited<ReturnType<typeof listOllamaModels>>
export type FreeListing = Awaited<ReturnType<typeof listOpenRouterFreeModels>>

/** The two free lists, each read once per wizard run and only when a question needs it. */
export interface FreeLists {
  ollama(): Promise<OllamaListing>
  openRouter(): Promise<FreeListing>
}

/** The name asked for at another model…: not empty, and within the model rules. */
const localNameProblem = (value: string): string | null => (value.trim() === '' ? 'a model name is needed' : modelProblem('openai-compatible', value.trim()))

const savedLocalModel = (current: Candidate): string | undefined => (presetOf(current.input) === 'local-ollama' ? current.input.model : undefined)

/** Where the Local model question starts: the current model if Ollama still has it, else the suggested one. */
export function localSuggestion(models: readonly LocalModel[], current: Candidate): string {
  return suggestedLocalModel(models.slice(0, MAX_LISTED_MODELS), savedLocalModel(current)) ?? ''
}

/** One of Ollama's chat models, or another typed; the select starts on the current one if Ollama still has it, else on the suggested one. */
export async function askLocalModel(ask: Prompts, name: string, models: readonly LocalModel[], current: Candidate): Promise<string> {
  const shown = models.slice(0, MAX_LISTED_MODELS)
  const suggested = localSuggestion(models, current)
  const question = `Local model for ${name}:`
  const listed = shown.map((model): Choice<string> => (model.sizeBytes === null ? { value: model.name, label: model.name } : { value: model.name, label: model.name, hint: formatSize(model.sizeBytes) }))
  const picked = await ask.select(question, [...listed, { value: ANOTHER_MODEL, label: ANOTHER_MODEL_LABEL }], suggested)
  if (picked !== ANOTHER_MODEL) return picked
  const initial = savedLocalModel(current) ?? suggested
  return (await ask.text(question, initial, localNameProblem)).trim()
}

/** An OpenRouter free id: picked from the current list where it can be read, else typed and held to the :free rule. */
export async function askFreeModel(ask: Prompts, name: string, listing: FreeListing, current: Candidate): Promise<string> {
  const question = `OpenRouter free model for ${name}:`
  if (listing.ok && listing.models.length > 0) {
    const shown = listing.models.slice(0, MAX_LISTED_MODELS)
    const saved = presetOf(current.input) === 'openrouter-free' ? current.input.model : undefined
    const initial = saved !== undefined && shown.includes(saved) ? saved : suggestedFreeModel(shown)
    const choices: Choice<string>[] = [...shown.map((id) => ({ value: id, label: id })), { value: ANOTHER_MODEL, label: ANOTHER_MODEL_LABEL }]
    const picked = await ask.select(question, choices, initial)
    if (picked !== ANOTHER_MODEL) return picked
  }
  return (await ask.text(question, OPENROUTER_FREE_DEFAULT_MODEL, freeModelProblem)).trim()
}

/** The Local row: open with a count of Ollama's chat models, or closed with what to do when there are none to run. */
export function localChoice(ollama: OllamaListing): Choice<FreePick> {
  const row = { value: 'preset:local-ollama' as const, label: PRESET_LABELS['local-ollama'] }
  if (!ollama.ok) return { ...row, disabled: OLLAMA_NOT_FOUND }
  const count = ollama.models.length
  if (count === 0) return { ...row, disabled: OLLAMA_NO_CHAT_MODELS }
  return { ...row, hint: `${LOCAL_HINT} · ${count} ${count === 1 ? 'model' : 'models'} installed` }
}

export const heading = (label: string): Choice<FreePick> => ({ value: 'heading', label, heading: true })


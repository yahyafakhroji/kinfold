// GET /observer/models?preset=<local-ollama|openrouter-free> lists Ollama's
// chat models (with sizes) or OpenRouter's free models, for the dashboard's
// Free group. Those answers need no CLI runner, so they work with the observer
// off. Ollama is never cached; the OpenRouter list is cached ten minutes. Logs
// carry the preset and result only. When both provider and preset are given,
// preset wins and provider is ignored.
//
// GET /observer/models?provider=<codex-cli|opencode-cli>: the model names the
// installed CLI reports, for the dashboard's model list. The runner is built
// with a placeholder model because listModels never reads it. Answers are the
// names or the ObserverError class only; CLI output, paths and env values stay
// inside the runner. Good answers are cached for ten minutes per provider, and
// callers for one provider share a single in-flight listing, so a page full of
// forms starts one process.

import type { CliObserverRunner } from '../../resources/observer/runners/cli-core'
import { CLI_LOGIN_PROVIDERS, type CliLoginProvider, type ObserverSettings, isCliLoginProvider, toObserverError } from '../../resources/observer/types'
import type { HttpFetch } from '../../resources/install-plan/env'
import { LOCAL_ENDPOINT, listOllamaModels, listOpenRouterFreeModels } from '../../resources/observer/free-models'
import type { RouteAnswer } from './data-routes'
import { MAX_MODEL_CHARS } from './settings-route'

const CACHE_MS = 10 * 60_000
const PLACEHOLDER_MODEL = '-'
const MAX_LISTED_MODELS = 200

export type ObserverModelsAnswer = { ok: true; models: string[]; sizes?: (number | null)[] } | { ok: false; errorClass: string }

const PRESETS = ['local-ollama', 'openrouter-free'] as const
type ListingPreset = (typeof PRESETS)[number]

export interface ObserverModelsRoute {
  (method: string, url: URL): Promise<RouteAnswer>
}

export function observerModelsRoute(
  cliRunnerFor: ((settings: ObserverSettings) => CliObserverRunner) | null,
  log: (line: string) => void,
  now: () => number,
  fetchModels: HttpFetch = fetch,
): ObserverModelsRoute {
  const cache = new Map<CliLoginProvider, { models: string[]; at: number }>()
  const inFlight = new Map<CliLoginProvider, Promise<ObserverModelsAnswer>>()

  const list = async (provider: CliLoginProvider, build: (settings: ObserverSettings) => CliObserverRunner): Promise<ObserverModelsAnswer> => {
    try {
      const listed = await build({ provider, model: PLACEHOLDER_MODEL, credentialRef: null, enabled: true, source: 'host' }).listModels()
      const models = listed.filter((name) => name.length <= MAX_MODEL_CHARS).slice(0, MAX_LISTED_MODELS)
      cache.set(provider, { models, at: now() })
      return { ok: true, models }
    } catch (error: unknown) {
      return { ok: false, errorClass: toObserverError(error).errorClass }
    }
  }

  const presetCache: { models: string[]; at: number } = { models: [], at: -Infinity }
  const presetInFlight = new Map<ListingPreset, Promise<ObserverModelsAnswer>>()

  const listPreset = async (preset: ListingPreset): Promise<ObserverModelsAnswer> => {
    if (preset === 'local-ollama') {
      const listed = await listOllamaModels(fetchModels, LOCAL_ENDPOINT)
      if (!listed.ok) return { ok: false, errorClass: listed.reason }
      if (listed.models.length === 0) return { ok: false, errorClass: 'no_chat_models' }
      const models = listed.models.slice(0, MAX_LISTED_MODELS)
      return { ok: true, models: models.map((m) => m.name), sizes: models.map((m) => m.sizeBytes) }
    }
    const listed = await listOpenRouterFreeModels(fetchModels)
    if (!listed.ok) return { ok: false, errorClass: listed.reason }
    const models = listed.models.slice(0, MAX_LISTED_MODELS)
    presetCache.models = models
    presetCache.at = now()
    return { ok: true, models }
  }

  const presetAnswer = async (preset: ListingPreset): Promise<ObserverModelsAnswer> => {
    if (preset === 'openrouter-free' && now() - presetCache.at < CACHE_MS) return { ok: true, models: presetCache.models }
    const shared = presetInFlight.get(preset)
    if (shared !== undefined) return shared
    const started = listPreset(preset).then((answer) => {
      log(`observer models preset=${preset} result=${answer.ok ? 'ok' : answer.errorClass}`)
      return answer
    }).finally(() => presetInFlight.delete(preset))
    presetInFlight.set(preset, started)
    return started
  }

  return async (method, url) => {
    if (method !== 'GET') return { status: 405, body: { error: 'method not allowed' } }
    const preset = url.searchParams.get('preset')
    if (preset !== null) {
      if (!PRESETS.includes(preset as ListingPreset)) return { status: 400, body: { error: `preset must be ${PRESETS.join(' or ')}` } }
      return { status: 200, body: await presetAnswer(preset as ListingPreset) }
    }
    const provider = url.searchParams.get('provider')
    if (!isCliLoginProvider(provider)) return { status: 400, body: { error: `provider must be one of ${CLI_LOGIN_PROVIDERS.join(', ')}` } }
    if (cliRunnerFor === null) return { status: 503, body: { error: 'the observer is off in this daemon' } }
    const cached = cache.get(provider)
    if (cached !== undefined && now() - cached.at < CACHE_MS) return { status: 200, body: { ok: true, models: cached.models } }
    const shared = inFlight.get(provider)
    if (shared !== undefined) return { status: 200, body: await shared }
    const started = list(provider, cliRunnerFor).then((answer) => {
      log(`observer models provider=${provider} result=${answer.ok ? 'ok' : answer.errorClass}`)
      return answer
    }).finally(() => inFlight.delete(provider))
    inFlight.set(provider, started)
    return { status: 200, body: await started }
  }
}

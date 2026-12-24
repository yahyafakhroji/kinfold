// The two free observer choices, recognised back from a plain provider row,
// and the lists that fill them: what Ollama has installed and which models
// OpenRouter offers for free. The OpenRouter listing sends no key.

import type { HttpFetch } from '../install-plan/env'
import { directIfLocal, isLoopbackEndpoint } from './endpoint'

export type Preset = 'local-ollama' | 'openrouter-free'

export const PRESET_LABELS: Readonly<Record<Preset, string>> = {
  'local-ollama': 'Local model (Ollama)',
  'openrouter-free': 'OpenRouter free model',
}

/** Ollama's address; LM Studio's is http://127.0.0.1:1234/v1. */
export const LOCAL_ENDPOINT = 'http://127.0.0.1:11434/v1'
export const OPENROUTER_FREE_DEFAULT_MODEL = 'google/gemma-4-26b-a4b-it:free'

const OLLAMA_PORT = '11434'
const OLLAMA_TIMEOUT_MS = 1500
const OPENROUTER_TIMEOUT_MS = 3000
const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models'
const FREE_SUFFIX = ':free'
const MAX_NAME_CHARS = 200
const MAX_MODELS = 200
const UNCLEAN = /[\p{Cc}\p{Cf}]/u
const EMBEDDING_NAME = /embed/i
/** 7B and up first: smaller models often leave out a field the observer needs. */
const LOCAL_PREFERENCE: readonly string[] = ['qwen2.5:7b', 'llama3.1:8b', 'qwen2.5:3b', 'llama3.2:3b', 'qwen2.5', 'llama3.2']

interface Row {
  provider: string
  model: string
  endpoint?: string
}

function isOllamaEndpoint(endpoint: string): boolean {
  if (!isLoopbackEndpoint(endpoint)) return false
  try {
    return new URL(endpoint).port === OLLAMA_PORT
  } catch {
    return false
  }
}

export function presetOf(row: Row): Preset | null {
  if (row.provider === 'openai-compatible' && row.endpoint !== undefined && isOllamaEndpoint(row.endpoint)) return 'local-ollama'
  if (row.provider === 'openrouter' && row.model.endsWith(FREE_SUFFIX)) return 'openrouter-free'
  return null
}

export function observerLabel(row: Row): string {
  const preset = presetOf(row)
  return preset === null ? `${row.provider}/${row.model}` : `${PRESET_LABELS[preset]} · ${row.model}`
}

export interface LocalModel {
  name: string
  sizeBytes: number | null
}

function isCleanName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_NAME_CHARS && !UNCLEAN.test(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isBert(details: unknown): boolean {
  if (!isRecord(details)) return false
  const families = [details.family, ...(Array.isArray(details.families) ? details.families : [])]
  return families.some((family) => typeof family === 'string' && /bert/i.test(family))
}

function toLocalModel(entry: unknown): LocalModel | null {
  if (!isRecord(entry) || !isCleanName(entry.name)) return null
  if (EMBEDDING_NAME.test(entry.name) || isBert(entry.details)) return null
  const size = entry.size
  return { name: entry.name, sizeBytes: typeof size === 'number' && Number.isFinite(size) ? size : null }
}

async function getJson(fetch: HttpFetch, url: string, timeoutMs: number): Promise<{ kind: 'down' } | { kind: 'bad' } | { kind: 'ok'; body: unknown }> {
  let response: Response
  try {
    response = await fetch(url, { ...directIfLocal(url), method: 'GET', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) })
  } catch {
    return { kind: 'down' }
  }
  if (!response.ok) return { kind: 'bad' }
  try {
    return { kind: 'ok', body: await response.json() }
  } catch {
    return { kind: 'bad' }
  }
}

export async function listOllamaModels(
  fetch: HttpFetch,
  endpoint: string,
  timeoutMs: number = OLLAMA_TIMEOUT_MS,
): Promise<{ ok: true; models: LocalModel[] } | { ok: false; reason: 'not_found' | 'bad_answer' }> {
  const base = endpoint.replace(/\/+$/, '').replace(/\/v1$/, '')
  const answer = await getJson(fetch, `${base}/api/tags`, timeoutMs)
  if (answer.kind === 'down') return { ok: false, reason: 'not_found' }
  if (answer.kind === 'bad' || !isRecord(answer.body) || !Array.isArray(answer.body.models)) return { ok: false, reason: 'bad_answer' }
  const models = answer.body.models.flatMap((entry) => toLocalModel(entry) ?? []).slice(0, MAX_MODELS)
  return { ok: true, models }
}

export async function listOpenRouterFreeModels(
  fetch: HttpFetch,
  timeoutMs: number = OPENROUTER_TIMEOUT_MS,
): Promise<{ ok: true; models: string[] } | { ok: false; reason: 'unreachable' | 'bad_answer' }> {
  const answer = await getJson(fetch, OPENROUTER_MODELS_URL, timeoutMs)
  if (answer.kind === 'down') return { ok: false, reason: 'unreachable' }
  if (answer.kind === 'bad' || !isRecord(answer.body) || !Array.isArray(answer.body.data)) return { ok: false, reason: 'bad_answer' }
  const models = answer.body.data
    .flatMap((entry) => (isRecord(entry) && isCleanName(entry.id) && entry.id.endsWith(FREE_SUFFIX) ? [entry.id] : []))
    .slice(0, MAX_MODELS)
  return { ok: true, models }
}

export function suggestedLocalModel(models: readonly LocalModel[], current?: string): string | null {
  if (current !== undefined && models.some((model) => model.name === current)) return current
  for (const prefix of LOCAL_PREFERENCE) {
    const match = models.find((model) => model.name.startsWith(prefix))
    if (match !== undefined) return match.name
  }
  return models[0]?.name ?? null
}

export function suggestedFreeModel(models: readonly string[]): string {
  return models.includes(OPENROUTER_FREE_DEFAULT_MODEL) ? OPENROUTER_FREE_DEFAULT_MODEL : (models[0] ?? OPENROUTER_FREE_DEFAULT_MODEL)
}

/** Decimal units: 1.9 GB, 640 MB. */
export function formatSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`
}

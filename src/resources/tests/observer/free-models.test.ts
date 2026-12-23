import { describe, expect, test } from 'bun:test'
import type { HttpFetch } from '../../install-plan/env'
import {
  LOCAL_ENDPOINT,
  OPENROUTER_FREE_DEFAULT_MODEL,
  formatSize,
  listOllamaModels,
  listOpenRouterFreeModels,
  observerLabel,
  presetOf,
  suggestedFreeModel,
  suggestedLocalModel,
} from '../../observer/free-models'

const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

/** A server that never answers but honours the abort signal, as fetch does. */
const neverAnswers: HttpFetch = (_url, init) =>
  new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
  })

describe('presetOf and observerLabel', () => {
  test('presetOf recognises Ollama on any loopback name and nothing else', () => {
    for (const endpoint of ['http://127.0.0.1:11434/v1', 'http://localhost:11434/v1', 'http://[::1]:11434/v1'])
      expect(presetOf({ provider: 'openai-compatible', model: 'qwen2.5:3b', endpoint })).toBe('local-ollama')
    expect(presetOf({ provider: 'openai-compatible', model: 'm', endpoint: 'https://gpu.example.com:11434/v1' })).toBeNull()
    expect(presetOf({ provider: 'openai-compatible', model: 'm', endpoint: 'http://127.0.0.1:1234/v1' })).toBeNull()
    expect(presetOf({ provider: 'openai-compatible', model: 'm' })).toBeNull()
    expect(presetOf({ provider: 'openrouter', model: 'z-ai/glm-5.3:free' })).toBe('openrouter-free')
    expect(presetOf({ provider: 'openrouter', model: 'openrouter/auto' })).toBeNull()
    expect(presetOf({ provider: 'claude-cli', model: 'haiku' })).toBeNull()
  })

  test('observerLabel names the preset', () => {
    expect(observerLabel({ provider: 'openai-compatible', model: 'qwen2.5:3b', endpoint: LOCAL_ENDPOINT })).toBe('Local model (Ollama) · qwen2.5:3b')
    expect(observerLabel({ provider: 'openrouter', model: 'a/b:free' })).toBe('OpenRouter free model · a/b:free')
    expect(observerLabel({ provider: 'claude-cli', model: 'haiku' })).toBe('claude-cli/haiku')
  })
})

describe('listOllamaModels', () => {
  test('reads /api/tags, drops embedding models and unclean names', async () => {
    let seen = ''
    const fake: HttpFetch = async (url) => {
      seen = url
      return json({
        models: [
          { name: 'qwen2.5:3b', size: 1_900_000_000, details: { family: 'qwen2' } },
          { name: 'nomic-embed-text:latest', size: 274_000_000, details: { family: 'nomic-bert' } },
          { name: 'all-minilm', size: 46_000_000, details: { family: 'x', families: ['bert'] } },
          { name: 'bad\u0007name', size: 1, details: { family: 'llama' } },
          { name: 'x'.repeat(201), size: 1, details: { family: 'llama' } },
        ],
      })
    }
    expect(await listOllamaModels(fake, LOCAL_ENDPOINT)).toEqual({ ok: true, models: [{ name: 'qwen2.5:3b', sizeBytes: 1_900_000_000 }] })
    expect(seen).toBe('http://127.0.0.1:11434/api/tags')
  })

  test('an Ollama with only embedding models answers an empty list', async () => {
    const fake: HttpFetch = async () => json({ models: [{ name: 'nomic-embed-text', size: 1, details: { family: 'nomic-bert' } }] })
    expect(await listOllamaModels(fake, LOCAL_ENDPOINT)).toEqual({ ok: true, models: [] })
  })

  test('gives up after the timeout, on a refused connection and on an answer that is not Ollama', async () => {
    expect(await listOllamaModels(neverAnswers, LOCAL_ENDPOINT, 20)).toEqual({ ok: false, reason: 'not_found' })
    const refused: HttpFetch = async () => {
      throw new Error('ECONNREFUSED')
    }
    expect(await listOllamaModels(refused, LOCAL_ENDPOINT)).toEqual({ ok: false, reason: 'not_found' })
    const html: HttpFetch = async () => new Response('<html></html>', { status: 200 })
    expect(await listOllamaModels(html, LOCAL_ENDPOINT)).toEqual({ ok: false, reason: 'bad_answer' })
    const wrongShape: HttpFetch = async () => json({ nope: true })
    expect(await listOllamaModels(wrongShape, LOCAL_ENDPOINT)).toEqual({ ok: false, reason: 'bad_answer' })
  })

  test('caps the list at 200 names', async () => {
    const models = Array.from({ length: 500 }, (_, i) => ({ name: `m${i}`, size: 1, details: { family: 'llama' } }))
    const result = await listOllamaModels(async () => json({ models }), LOCAL_ENDPOINT)
    expect(result.ok && result.models.length).toBe(200)
  })
})

describe('listOpenRouterFreeModels', () => {
  test('keeps only clean :free ids and sends no key', async () => {
    let seenUrl = ''
    let seenHeaders: Headers | null = null
    const data = [
      { id: 'vendor/paid' },
      { id: 'vendor/one:free' },
      { id: 'vendor/ctrl\u0007:free' },
      { id: 'vendor/two:free' },
      { id: `${'x'.repeat(200)}:free` },
      { id: 'vendor/three:free' },
    ]
    const fake: HttpFetch = async (url, init) => {
      seenUrl = url
      seenHeaders = new Headers(init.headers)
      return json({ data })
    }
    const result = await listOpenRouterFreeModels(fake)
    expect(seenUrl).toBe('https://openrouter.ai/api/v1/models')
    expect(seenHeaders!.has('authorization')).toBe(false)
    expect(result).toEqual({ ok: true, models: ['vendor/one:free', 'vendor/two:free', 'vendor/three:free'] })
  })

  test('caps the list at 200 ids', async () => {
    const data = Array.from({ length: 500 }, (_, i) => ({ id: `vendor/model-${i}:free` }))
    const result = await listOpenRouterFreeModels(async () => json({ data }))
    expect(result.ok && result.models.length).toBe(200)
  })

  test('reports unreachable on a timeout and bad_answer on a wrong shape', async () => {
    expect(await listOpenRouterFreeModels(neverAnswers, 20)).toEqual({ ok: false, reason: 'unreachable' })
    expect(await listOpenRouterFreeModels(async () => json({ nope: 1 }))).toEqual({ ok: false, reason: 'bad_answer' })
  })
})

describe('suggestions and sizes', () => {
  test('suggested models follow the preference order', () => {
    expect(suggestedLocalModel([{ name: 'qwen2.5:7b', sizeBytes: null }, { name: 'qwen2.5:3b', sizeBytes: null }])).toBe('qwen2.5:7b')
    expect(suggestedLocalModel([{ name: 'qwen2.5:3b', sizeBytes: null }, { name: 'llama3.1:8b', sizeBytes: null }])).toBe('llama3.1:8b')
    expect(suggestedLocalModel([{ name: 'mistral', sizeBytes: null }, { name: 'llama3.2:3b', sizeBytes: null }])).toBe('llama3.2:3b')
    expect(suggestedLocalModel([{ name: 'phi4', sizeBytes: null }], 'phi4')).toBe('phi4')
    expect(suggestedLocalModel([{ name: 'phi4', sizeBytes: null }, { name: 'gemma', sizeBytes: null }])).toBe('phi4')
    expect(suggestedLocalModel([])).toBeNull()
    expect(suggestedFreeModel(['a:free', OPENROUTER_FREE_DEFAULT_MODEL])).toBe(OPENROUTER_FREE_DEFAULT_MODEL)
    expect(suggestedFreeModel(['a:free'])).toBe('a:free')
  })

  test('formatSize uses decimal units', () => {
    expect(formatSize(1_900_000_000)).toBe('1.9 GB')
    expect(formatSize(640_000_000)).toBe('640 MB')
  })
})

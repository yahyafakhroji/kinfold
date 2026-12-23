import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type DashboardRig, startRig } from '../dashboard/test-support'
import { type TempStore, openTempStore } from '../../../resources/tests/observer/test-support'
import type { CliObserverRunner } from '../../../resources/observer/runners/cli-core'
import { ObserverError, type ObserverSettings } from '../../../resources/observer/types'
import { observerModelsRoute } from '../../daemon/observer-models-route'

const LEAK = 'LISTING-OUTPUT-AND-/Users/secret/path'
let temp: TempStore
let rig: DashboardRig
let built: ObserverSettings[]
let listing: () => Promise<string[]>

beforeEach(() => {
  temp = openTempStore('sam-models-')
  built = []
  listing = async () => ['gpt-a', 'gpt-b']
  const cliRunnerFor = (settings: ObserverSettings): CliObserverRunner => {
    built.push(settings)
    return { listModels: () => listing() } as unknown as CliObserverRunner
  }
  rig = startRig(temp.dataDir, { observer: { runnerFor: () => { throw new Error('unused') }, cliRunnerFor, tickMs: 3_600_000, resetCheckMs: 3_600_000 } })
})
afterEach(async () => {
  await rig.stop()
  temp.cleanup()
})

const models = (provider: string) => rig.bearer('GET', `/observer/models?provider=${provider}`)

test('lists models from a runner built with the placeholder model, then serves the cache', async () => {
  expect(await (await models('codex-cli')).json()).toEqual({ ok: true, models: ['gpt-a', 'gpt-b'] })
  listing = async () => ['changed']
  expect(await (await models('codex-cli')).json()).toEqual({ ok: true, models: ['gpt-a', 'gpt-b'] })
  expect(built).toEqual([{ provider: 'codex-cli', model: '-', credentialRef: null, enabled: true, source: 'host' }])
  expect(await (await models('opencode-cli')).json()).toEqual({ ok: true, models: ['changed'] })
})

test('a failure answers its class only, is not cached, and logs provider and class only', async () => {
  listing = async () => { throw new ObserverError('cli_missing', LEAK) }
  const text = await (await models('codex-cli')).text()
  expect(JSON.parse(text)).toEqual({ ok: false, errorClass: 'cli_missing' })
  expect(text).not.toContain(LEAK)
  expect(rig.logs).toContain('observer models provider=codex-cli result=cli_missing')
  expect(rig.logs.join('\n')).not.toContain(LEAK)
  listing = async () => ['now-works']
  expect(await (await models('codex-cli')).json()).toEqual({ ok: true, models: ['now-works'] })
})

test('an unexpected error maps to internal without its text', async () => {
  listing = async () => { throw new TypeError(LEAK) }
  const text = await (await models('codex-cli')).text()
  expect(JSON.parse(text)).toEqual({ ok: false, errorClass: 'internal' })
  expect(text).not.toContain(LEAK)
})

test('only the CLI providers are accepted, without echoing the value; only GET', async () => {
  for (const provider of ['openrouter', 'bogus-secret-value', '']) {
    const response = await models(provider)
    expect(response.status).toBe(400)
    const text = await response.text()
    expect(text).toContain('provider')
    expect(text).not.toContain('bogus-secret-value')
  }
  expect((await rig.bearer('POST', '/observer/models?provider=codex-cli')).status).toBe(405)
  expect(built).toEqual([])
})

test('without a CLI runner factory the route says 503', async () => {
  await rig.stop()
  rig = startRig(temp.dataDir)
  expect((await models('codex-cli')).status).toBe(503)
})

test('the cache expires after ten minutes', async () => {
  let clock = 1_000
  let calls = 0
  const route = observerModelsRoute(
    () => ({ listModels: async () => [`call-${++calls}`] }) as unknown as CliObserverRunner,
    () => {},
    () => clock,
  )
  const url = new URL('http://x/observer/models?provider=codex-cli')
  expect((await route('GET', url)).body).toEqual({ ok: true, models: ['call-1'] })
  clock += 9 * 60_000
  expect((await route('GET', url)).body).toEqual({ ok: true, models: ['call-1'] })
  clock += 2 * 60_000
  expect((await route('GET', url)).body).toEqual({ ok: true, models: ['call-2'] })
})

test('same-provider callers share one listing, a failure included and not cached; other providers run alongside', async () => {
  let calls = 0
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  let fail = true
  const route = observerModelsRoute(
    () => ({ listModels: async () => { calls++; await gate; if (fail) throw new ObserverError('timeout', LEAK); return ['m'] } }) as unknown as CliObserverRunner,
    () => {},
    () => 0,
  )
  const codex = new URL('http://x/observer/models?provider=codex-cli')
  const open = new URL('http://x/observer/models?provider=opencode-cli')
  const pending = [route('GET', codex), route('GET', codex), route('GET', open)]
  await Bun.sleep(10)
  expect(calls).toBe(2)
  release()
  const answers = await Promise.all(pending)
  expect(answers.map((a) => a.body)).toEqual(Array(3).fill({ ok: false, errorClass: 'timeout' }))
  fail = false
  expect((await route('GET', codex)).body).toEqual({ ok: true, models: ['m'] })
  expect(calls).toBe(3)
})

test('listed names are capped at 200 entries and overlong names are dropped', async () => {
  const many = [...Array(250).keys()].map((n) => `m${n}`)
  const route = observerModelsRoute(() => ({ listModels: async () => ['x'.repeat(201), ...many] }) as unknown as CliObserverRunner, () => {}, () => 0)
  const body = (await route('GET', new URL('http://x/observer/models?provider=codex-cli'))).body as { models: string[] }
  expect(body.models).toHaveLength(200)
  expect(body.models[0]).toBe('m0')
})

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const presetUrl = (preset: string) => new URL(`http://x/observer/models?preset=${preset}`)

function presetRoute(fetchImpl: (url: string) => Promise<Response>, log: (line: string) => void = () => {}, now: () => number = () => 0, cliRunnerFor: Parameters<typeof observerModelsRoute>[0] = null) {
  return observerModelsRoute(cliRunnerFor, log, now, (url) => fetchImpl(url))
}

test('preset=local-ollama lists chat models with sizes in the same order, with the observer off', async () => {
  const urls: string[] = []
  const route = presetRoute(async (url) => {
    urls.push(url)
    return json({ models: [{ name: 'qwen2.5:3b', size: 1900 }, { name: 'nomic-embed-text' }, { name: 'llama3.2:3b' }] })
  })
  expect((await route('GET', presetUrl('local-ollama'))).body).toEqual({ ok: true, models: ['qwen2.5:3b', 'llama3.2:3b'], sizes: [1900, null] })
  expect(urls).toEqual(['http://127.0.0.1:11434/api/tags'])
})

test('preset=local-ollama answers not_found, bad_answer and no_chat_models, and is not cached', async () => {
  let mode: 'down' | 'html' | 'embed' | 'ok' = 'down'
  let calls = 0
  const route = presetRoute(async () => {
    calls++
    if (mode === 'down') throw new Error(LEAK)
    if (mode === 'html') return new Response('<html>', { status: 200 })
    if (mode === 'embed') return json({ models: [{ name: 'nomic-embed-text' }] })
    return json({ models: [{ name: 'm1' }] })
  })
  const url = presetUrl('local-ollama')
  expect((await route('GET', url)).body).toEqual({ ok: false, errorClass: 'not_found' })
  mode = 'html'
  expect((await route('GET', url)).body).toEqual({ ok: false, errorClass: 'bad_answer' })
  mode = 'embed'
  expect((await route('GET', url)).body).toEqual({ ok: false, errorClass: 'no_chat_models' })
  mode = 'ok'
  expect((await route('GET', url)).body).toEqual({ ok: true, models: ['m1'], sizes: [null] })
  expect((await route('GET', url)).body).toEqual({ ok: true, models: ['m1'], sizes: [null] })
  expect(calls).toBe(5)
})

test('preset=openrouter-free lists free models, caches for ten minutes, and does not cache a failure', async () => {
  let clock = 1_000
  let calls = 0
  let fail = true
  const route = presetRoute(async () => {
    calls++
    if (fail) throw new Error(LEAK)
    return json({ data: [{ id: `a/b-${calls}:free` }, { id: 'c/d' }] })
  }, () => {}, () => clock)
  const url = presetUrl('openrouter-free')
  expect((await route('GET', url)).body).toEqual({ ok: false, errorClass: 'unreachable' })
  fail = false
  expect((await route('GET', url)).body).toEqual({ ok: true, models: ['a/b-2:free'] })
  clock += 9 * 60_000
  expect((await route('GET', url)).body).toEqual({ ok: true, models: ['a/b-2:free'] })
  expect(calls).toBe(2)
  clock += 2 * 60_000
  expect((await route('GET', url)).body).toEqual({ ok: true, models: ['a/b-3:free'] })
  expect(calls).toBe(3)
})

test('preset=openrouter-free answers bad_answer for a body without data', async () => {
  const route = presetRoute(async () => json({ nope: true }))
  expect((await route('GET', presetUrl('openrouter-free'))).body).toEqual({ ok: false, errorClass: 'bad_answer' })
})

test('callers for one preset share one in-flight request', async () => {
  let calls = 0
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  const route = presetRoute(async () => { calls++; await gate; return json({ models: [{ name: 'm' }] }) })
  const pending = [route('GET', presetUrl('local-ollama')), route('GET', presetUrl('local-ollama'))]
  await Bun.sleep(10)
  expect(calls).toBe(1)
  release()
  const answers = await Promise.all(pending)
  expect(answers.map((a) => a.body)).toEqual(Array(2).fill({ ok: true, models: ['m'], sizes: [null] }))
})

test('an unknown preset is a 400 that does not echo the value, and preset wins over provider', async () => {
  const route = presetRoute(async () => json({ models: [{ name: 'm' }] }))
  const bad = await route('GET', presetUrl('bogus-secret-value'))
  expect(bad.status).toBe(400)
  expect(bad.body).toEqual({ error: 'preset must be local-ollama or openrouter-free' })
  const both = await route('GET', new URL('http://x/observer/models?provider=codex-cli&preset=local-ollama'))
  expect(both.body).toEqual({ ok: true, models: ['m'], sizes: [null] })
})

test('the preset log line carries the preset and result only, no model names', async () => {
  const lines: string[] = []
  const okRoute = presetRoute(async () => json({ models: [{ name: 'secret-model-name' }] }), (line) => lines.push(line))
  await okRoute('GET', presetUrl('local-ollama'))
  const downRoute = presetRoute(async () => { throw new Error(LEAK) }, (line) => lines.push(line))
  await downRoute('GET', presetUrl('openrouter-free'))
  expect(lines).toEqual(['observer models preset=local-ollama result=ok', 'observer models preset=openrouter-free result=unreachable'])
})

test('through the daemon with the observer off an unknown preset is 400 and a provider list stays 503', async () => {
  await rig.stop()
  rig = startRig(temp.dataDir)
  const response = await rig.bearer('GET', '/observer/models?preset=nope')
  expect(response.status).toBe(400)
  expect((await models('codex-cli')).status).toBe(503)
})

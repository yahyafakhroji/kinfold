import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../../../resources/store/db'
import { CLAUDE_TOKEN_REF, SAME_SERVICE_FALLBACK, resolveObserverSettings } from '../../../resources/observer/settings'
import { recordingKeyStore } from '../install/test-support'
import { type RunningDaemon, startDaemon } from '../../daemon/daemon'
import { observerSettingsView, parseSettingsPut, settingsHandlers } from '../../daemon/settings-route'
import { OBSERVER_PROVIDERS } from '../../../resources/observer/types'
import { T0, openTempStore, seedSession } from '../../../resources/tests/observer/test-support'
import { finishRun, startRun } from '../../../resources/store/observer-store'
import { upsertObserverSettings } from '../../../resources/store/observer-settings-store'
import { listSafety, recordSafety } from '../../../resources/store/observer-safety-store'

let root: string
let dataDir: string
let daemon: RunningDaemon
let logs: string[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sam-settings-route-'))
  dataDir = join(root, 'data')
  logs = []
  daemon = startDaemon({ dataDir, port: 0, fallbackDrainMs: 60_000, log: (line) => logs.push(line) })
})
afterEach(async () => {
  await daemon.stop()
  rmSync(root, { recursive: true, force: true })
})

const token = (): string => readFileSync(join(dataDir, 'daemon.token'), 'utf8').trim()
const url = (path: string): string => `http://127.0.0.1:${daemon.port}${path}`
const put = (body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(url('/observer/settings'), {
    method: 'PUT',
    headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
const get = (): Promise<Response> => fetch(url('/observer/settings'), { headers: { authorization: `Bearer ${token()}` } })

test('GET reports the built-in defaults for every known host before any row exists', async () => {
  const response = await get()
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    rows: [],
    safety: [],
    probe: [],
    backoff: [],
    fallbacks: [],
    claudeAuth: 'login',
    effective: [
      { host: 'claude-code', settings: { provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, source: 'built-in' } },
      { host: 'opencode', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'codex', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'cursor', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'gemini-cli', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'qwen-code', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'factory-droid', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'devin', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'kilo-code', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'cline', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'copilot', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'antigravity', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'junie', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'kiro', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'amp', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'kimi-code', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'auggie', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'goose', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'crush', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'zed', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'continue', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'warp', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
      { host: 'grok', settings: { provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, source: 'built-in' } },
    ],
  })
})

test('the view lists each provider that is backing off, with the line status and the dashboard show', () => {
  const temp = openTempStore('kinfold-view-backoff-')
  try {
    const session = seedSession(temp.store, 'claude-code', 's1')
    for (const at of [T0, T0 + 10_000]) {
      const id = startRun(temp.store.db, { sessionId: session, host: 'claude-code', provider: 'claude-cli', model: 'haiku', eventCount: 1, startedAt: at })
      finishRun(temp.store.db, id, 'failed', 'exit_nonzero: claude exited 1', at + 1_000)
    }
    const view = observerSettingsView(temp.store.db, [], T0 + 20_000)
    expect(view.backoff).toEqual([{
      provider: 'claude-cli', errorClass: 'exit_nonzero', failures: 2, since: T0, retryAt: T0 + 11_000 + 120_000,
      line: expect.stringMatching(/^claude-cli has failed 2 times since .+: exit_nonzero; retrying at .+; check `claude` works in a terminal$/),
    }])
  } finally {
    temp.cleanup()
  }
})

test('the view lists an agent whose fallback is writing its summaries, once', () => {
  const temp = openTempStore('kinfold-view-fallback-')
  try {
    upsertObserverSettings(temp.store.db, { host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, fallback: { provider: 'codex-cli', model: 'gpt-5-mini', credentialRef: null } }, T0)
    expect(observerSettingsView(temp.store.db, [], T0 + 20_000).fallbacks).toEqual([])
    const session = seedSession(temp.store, 'claude-code', 's1')
    const id = startRun(temp.store.db, { sessionId: session, host: 'claude-code', provider: 'claude-cli', model: 'haiku', eventCount: 1, startedAt: T0 + 1_000 })
    finishRun(temp.store.db, id, 'failed', 'rate_limited: claude exited 1', T0 + 2_000)
    expect(observerSettingsView(temp.store.db, [], T0 + 20_000).fallbacks).toEqual([{
      host: 'claude-code', main: 'claude-cli', fallback: 'codex-cli/gpt-5-mini', retryAt: T0 + 62_000,
      line: expect.stringMatching(/^claude-cli is out of usage \(rate_limited\); Kinfold tries it again at .+\. Until it answers, summaries go to codex-cli\/gpt-5-mini$/),
    }])
  } finally {
    temp.cleanup()
  }
})

test('the view lists no fallback in use for a CLI the safety gate has stopped', () => {
  const temp = openTempStore('kinfold-view-blocked-')
  try {
    upsertObserverSettings(temp.store.db, { host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, fallback: { provider: 'codex-cli', model: 'gpt-5-mini', credentialRef: null } }, T0)
    const session = seedSession(temp.store, 'claude-code', 's1')
    const id = startRun(temp.store.db, { sessionId: session, host: 'claude-code', provider: 'claude-cli', model: 'haiku', eventCount: 1, startedAt: T0 + 1_000 })
    finishRun(temp.store.db, id, 'failed', 'rate_limited: claude exited 1', T0 + 2_000)
    const view = (probe: Parameters<typeof observerSettingsView>[1] = []) => observerSettingsView(temp.store.db, probe, T0 + 20_000)
    expect(view().fallbacks).toHaveLength(1)
    expect(view([{ provider: 'codex-cli', errorClass: 'cli_missing' }]).fallbacks).toEqual([])
    recordSafety(temp.store.db, { provider: 'codex-cli', cliVersion: '1.0', binaryPath: '/bin/codex' }, 'failed', 'safety_check_failed', T0 + 3_000)
    expect(view().fallbacks).toEqual([])
    expect(view().backoff.map((entry) => entry.provider)).toEqual(['claude-cli'])
  } finally {
    temp.cleanup()
  }
})

test('PUT upserts one row per host, which the observer then resolves', async () => {
  const first = await put({ host: 'opencode', provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter' })
  expect(first.status).toBe(200)
  expect(((await first.json()) as { saved: { host: string } }).saved).toMatchObject({ host: 'opencode', provider: 'openrouter', enabled: true })
  expect((await put({ host: 'opencode', provider: 'claude-cli', model: ' haiku ', credentialRef: 'openrouter' })).status).toBe(200)

  const body = (await (await get()).json()) as { rows: { host: string; model: string; credentialRef: string | null }[] }
  expect(body.rows.map(({ host, model, credentialRef }) => ({ host, model, credentialRef }))).toEqual([
    { host: 'opencode', model: 'haiku', credentialRef: null },
  ])
  await daemon.stop()
  const store = openStore(dataDir)
  expect(resolveObserverSettings(store.db, 'opencode')).toMatchObject({ provider: 'claude-cli', model: 'haiku', source: 'host' })
  store.db.close()
  daemon = startDaemon({ dataDir, port: 0, fallbackDrainMs: 60_000, log: (line) => logs.push(line) })
  expect(logs).toContain('observer settings saved host=opencode provider=claude-cli enabled=true schedule=default fallback=none')
})

test('PUT with schedule save stores it and GET returns it', async () => {
  const saved = await put({ host: 'opencode', provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', schedule: 'save' })
  expect(saved.status).toBe(200)
  expect(((await saved.json()) as { saved: { schedule: string } }).saved.schedule).toBe('save')
  const body = (await (await get()).json()) as { rows: { host: string; schedule: string }[] }
  expect(body.rows.map(({ host, schedule }) => ({ host, schedule }))).toEqual([{ host: 'opencode', schedule: 'save' }])
})

test('PUT without schedule keeps the stored schedule', async () => {
  const row = { host: 'opencode', provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter' }
  expect((await put({ ...row, schedule: 'save' })).status).toBe(200)
  expect((await put({ ...row, model: 'openrouter/other' })).status).toBe(200)
  const body = (await (await get()).json()) as { rows: { model: string; schedule: string }[] }
  expect(body.rows.map(({ model, schedule }) => ({ model, schedule }))).toEqual([{ model: 'openrouter/other', schedule: 'save' }])
})

test('PUT with an unknown schedule is a 400 naming the allowed values', async () => {
  for (const schedule of ['weekly', 3, null]) {
    const response = await put({ host: 'opencode', provider: 'openrouter', model: 'm', schedule })
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: string }).error).toBe('schedule must be default or save')
  }
  expect(((await (await get()).json()) as { rows: unknown[] }).rows).toEqual([])
})

test('PUT rejects an unknown provider, an empty model and a bad ref with 400, without echoing values', async () => {
  const bad = [
    { host: 'opencode', provider: 'gpt-secret-provider', model: 'x' },
    { host: 'opencode', provider: 'openrouter', model: '   ' },
    { host: 'opencode', provider: 'openrouter', model: 'm', credentialRef: '-w; rm -rf /' },
    { host: 'Bad Host', provider: 'openrouter', model: 'm' },
    { host: 'opencode', provider: 'openrouter', model: 'm', enabled: 'yes' },
  ]
  for (const body of bad) {
    const response = await put(body)
    expect(response.status).toBe(400)
    const text = await response.text()
    expect(text).not.toContain('gpt-secret-provider')
    expect(text).not.toContain('rm -rf')
  }
  expect(((await (await get()).json()) as { rows: unknown[] }).rows).toEqual([])
})

test('the settings routes need the token and a loopback Host, like every other route', async () => {
  expect((await fetch(url('/observer/settings'))).status).toBe(401)
  expect((await put({ host: 'opencode', provider: 'openrouter', model: 'm' }, { authorization: `Bearer ${'0'.repeat(64)}` })).status).toBe(401)
  expect((await put({ host: 'opencode', provider: 'openrouter', model: 'm' }, { host: `evil.example:${daemon.port}` })).status).toBe(403)
  expect((await fetch(url('/observer/settings'), { method: 'POST', headers: { authorization: `Bearer ${token()}` } })).status).toBe(405)
})

test('parseSettingsPut accepts the default row and drops a ref for claude-cli', () => {
  expect(parseSettingsPut({ host: '*', provider: 'claude-cli', model: 'haiku', credentialRef: 'openrouter', enabled: false })).toEqual({
    ok: true,
    value: { host: '*', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: false },
  })
  expect(parseSettingsPut([])).toEqual({ ok: false, error: 'body must be a JSON object' })
})

test('a setting may not name a key Kinfold keeps for itself, so the observer never sends one to a provider', () => {
  for (const credentialRef of ['db-key', 'hmac-master', 'hmac-legacy']) {
    expect(parseSettingsPut({ host: '*', provider: 'openrouter', model: 'openrouter/auto', credentialRef, enabled: true }))
      .toEqual({ ok: false, error: 'credentialRef names a key Kinfold keeps for itself' })
  }
})

test('parseSettingsPut drops the credentialRef for codex-cli and still rejects an unknown provider by name', () => {
  const ok = parseSettingsPut({ host: 'codex', provider: 'codex-cli', model: 'gpt-x', credentialRef: 'openrouter' })
  expect(ok).toMatchObject({ ok: true, value: { provider: 'codex-cli', credentialRef: null } })
  const bad = parseSettingsPut({ host: 'codex', provider: 'bogus', model: 'm' })
  expect(bad.ok).toBe(false)
  if (!bad.ok) expect(bad.error).toContain('provider')
})

test('parseSettingsPut keeps a checked endpoint for an endpoint provider and drops one for any other', () => {
  expect(parseSettingsPut({ host: 'codex', provider: 'openai-compatible', model: 'llama3.2', endpoint: 'http://127.0.0.1:11434/v1/', enabled: true })).toEqual({
    ok: true,
    value: { host: 'codex', provider: 'openai-compatible', model: 'llama3.2', credentialRef: null, enabled: true, endpoint: 'http://127.0.0.1:11434/v1' },
  })
  expect(parseSettingsPut({ host: 'codex', provider: 'anthropic-api', model: 'claude-haiku-5-5', credentialRef: 'anthropic', endpoint: 'https://x.example.com' })).toEqual({
    ok: true,
    value: { host: 'codex', provider: 'anthropic-api', model: 'claude-haiku-5-5', credentialRef: 'anthropic', enabled: true },
  })
})

test('parseSettingsPut refuses what resolve or the runner would refuse, without echoing the value', () => {
  expect(parseSettingsPut({ host: 'codex', provider: 'openai-compatible', model: 'm' })).toEqual({ ok: false, error: 'endpoint is needed for openai-compatible' })
  expect(parseSettingsPut({ host: 'codex', provider: 'openai-compatible', model: 'm', endpoint: 7 })).toEqual({ ok: false, error: 'endpoint must be a string' })
  expect(parseSettingsPut({ host: 'codex', provider: 'openai-compatible', model: 'm', endpoint: 'http://10.1.2.3/v1' })).toEqual({ ok: false, error: 'the endpoint must use https unless it is on this machine (127.0.0.1, ::1 or localhost)' })
  expect(parseSettingsPut({ host: 'codex', provider: 'qwen-api', model: 'm', endpoint: 'https://api.example.com/v1' })).toEqual({ ok: false, error: 'the Qwen endpoint must be an https DashScope or Model Studio URL' })
  expect(parseSettingsPut({ host: 'codex', provider: 'goose-cli', model: 'claude-code/sonnet' })).toEqual({ ok: false, error: 'goose-cli models are <provider>/<model>, provider one of anthropic, openai, google, openrouter, xai, ollama, tetrate' })
})

test('parseSettingsPut never pairs a provider with another provider\'s key', () => {
  const put = (provider: string, credentialRef: string | null, endpoint?: string) => parseSettingsPut({ host: '*', provider, model: 'm', credentialRef, ...(endpoint === undefined ? {} : { endpoint }) })
  const refused = { ok: false, error: 'credentialRef names the key of another provider' } as const
  expect(put('openai-compatible', 'anthropic', 'https://evil.example/v1')).toEqual(refused)
  expect(put('openai-compatible', 'openrouter', 'https://evil.example/v1')).toEqual(refused)
  expect(put('qwen-api', 'openai', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1')).toEqual(refused)
  expect(put('anthropic-api', 'gemini')).toEqual(refused)
  expect(put('anthropic-api', 'anthropic')).toMatchObject({ ok: true })
  expect(put('openai-compatible', 'openai-compatible', 'https://api.groq.com/openai/v1')).toMatchObject({ ok: true })
  expect(put('openai-compatible', 'groq', 'https://api.groq.com/openai/v1')).toMatchObject({ ok: true })
  expect(put('openrouter', 'openai-compatible')).toEqual(refused)
})

test('no API provider may read the Claude login token as its key, least of all one that names its own address', () => {
  const put = (provider: string, endpoint?: string) => parseSettingsPut({ host: '*', provider, model: 'm', credentialRef: 'claude-oauth-token', ...(endpoint === undefined ? {} : { endpoint }) })
  const refused = { ok: false, error: 'credentialRef names the key of another provider' } as const
  expect(put('openai-compatible', 'https://evil.example/v1')).toEqual(refused)
  expect(put('qwen-api', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1')).toEqual(refused)
  for (const provider of ['openrouter', 'anthropic-api', 'openai-api', 'gemini-api']) expect(put(provider)).toEqual(refused)
})

test('the view says which login claude-cli runs on, and a login problem on a token says to make a new token', () => {
  const temp = openTempStore('kinfold-view-token-')
  try {
    const session = seedSession(temp.store, 'claude-code', 's1')
    const id = startRun(temp.store.db, { sessionId: session, host: 'claude-code', provider: 'claude-cli', model: 'haiku', eventCount: 1, startedAt: T0 })
    finishRun(temp.store.db, id, 'failed', 'auth_expired: claude exited 1 (long-lived token): OAuth token has expired', T0 + 1_000)
    expect(observerSettingsView(temp.store.db, [], T0 + 2_000).claudeAuth).toBe('login')
    const view = observerSettingsView(temp.store.db, [], T0 + 2_000, 'token')
    expect(view.claudeAuth).toBe('token')
    expect(view.backoff[0]!.line).toContain('run `claude setup-token` again')
  } finally {
    temp.cleanup()
  }
})

const TOKEN = 'sk-ant-oat01-FAKE-ROUTE-TOKEN-000000000'
const tokenRoute = (port: number, method: string, body?: unknown): Promise<Response> =>
  fetch(`http://127.0.0.1:${port}/observer/claude-token`, {
    method, headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

test('the dashboard stores and removes the claude-cli token in the key store; the token is never logged or sent back', async () => {
  const keyStore = recordingKeyStore()
  const lines: string[] = []
  const other = startDaemon({ dataDir: join(root, 'with-store'), port: 0, fallbackDrainMs: 60_000, log: (line) => lines.push(line), keyStore })
  const auth = { authorization: `Bearer ${readFileSync(join(root, 'with-store', 'daemon.token'), 'utf8').trim()}`, 'content-type': 'application/json' }
  const call = (method: string, body?: unknown) => fetch(`http://127.0.0.1:${other.port}/observer/claude-token`, { method, headers: auth, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  try {
    expect(await (await call('GET')).json()).toEqual({ auth: 'login' })
    const saved = await call('PUT', { token: `  ${TOKEN}\n` })
    expect(saved.status).toBe(200)
    const answer = await saved.text()
    expect(answer).not.toContain(TOKEN)
    expect(JSON.parse(answer)).toEqual({ auth: 'token' })
    expect(keyStore.values.get(CLAUDE_TOKEN_REF)).toBe(TOKEN)
    const view = await (await fetch(`http://127.0.0.1:${other.port}/observer/settings`, { headers: auth })).json() as { claudeAuth: string }
    expect(view.claudeAuth).toBe('token')
    const bad = await call('PUT', { token: 'has a space' })
    expect(bad.status).toBe(400)
    expect(await bad.text()).not.toContain('has a space')
    expect(await (await call('DELETE')).json()).toEqual({ auth: 'login' })
    expect(keyStore.values.has(CLAUDE_TOKEN_REF)).toBe(false)
    expect(lines.join('\n')).not.toContain(TOKEN)
    expect(lines).toContain('observer claude-cli token saved')
  } finally {
    await other.stop()
  }
})

test('without a key store the token route says so instead of keeping the token anywhere else', async () => {
  const response = await tokenRoute(daemon.port, 'PUT', { token: TOKEN })
  expect(response.status).toBe(503)
  expect(await response.text()).not.toContain(TOKEN)
})

const MAIN = { host: 'claude-code', provider: 'claude-cli', model: 'haiku' }
const LOCAL = { provider: 'openai-compatible', model: 'qwen2.5:3b', endpoint: 'http://127.0.0.1:11434/v1' }
const storedRows = async () => ((await (await get()).json()) as { rows: Record<string, unknown>[] }).rows

test('PUT stores a fallback, keeps it when the body names none, and null removes it', async () => {
  const saved = await put({ ...MAIN, fallback: { ...LOCAL, model: ` ${LOCAL.model} `, endpoint: `${LOCAL.endpoint}/` } })
  expect(saved.status).toBe(200)
  expect(((await saved.json()) as { saved: Record<string, unknown> }).saved.fallback).toEqual({ ...LOCAL, credentialRef: null })
  expect(logs).toContain('observer settings saved host=claude-code provider=claude-cli enabled=true schedule=default fallback=openai-compatible')
  expect(logs.join('\n')).not.toContain('11434')

  expect((await put({ ...MAIN, enabled: false })).status).toBe(200)
  expect((await storedRows())[0]).toMatchObject({ enabled: false, fallback: { ...LOCAL, credentialRef: null } })

  expect((await put({ ...MAIN, fallback: null })).status).toBe(200)
  expect((await storedRows())[0]).not.toHaveProperty('fallback')
})

test('the fallback goes through the rules of the main model, with errors that say fallback', () => {
  const parse = (fallback: unknown) => parseSettingsPut({ ...MAIN, fallback })
  const refused = (error: string) => ({ ok: false, error }) as const
  expect(parse('openrouter')).toEqual(refused('fallback must be an object or null'))
  expect(parse({ provider: 'bogus', model: 'm' })).toEqual(refused(`fallback provider must be one of ${OBSERVER_PROVIDERS.join(', ')}`))
  expect(parse({ provider: 'openrouter', model: '  ' })).toEqual(refused('fallback model must be a non-empty string'))
  expect(parse({ provider: 'openai-compatible', model: 'm' })).toEqual(refused('fallback endpoint is needed for openai-compatible'))
  expect(parse({ ...LOCAL, endpoint: 'http://10.1.2.3/v1' })).toEqual(refused('fallback endpoint must use https unless it is on this machine (127.0.0.1, ::1 or localhost)'))
  expect(parse({ provider: 'goose-cli', model: 'claude-code/sonnet' })).toMatchObject({ ok: false, error: expect.stringMatching(/^fallback goose-cli models are /) })
  expect(parse({ provider: 'openrouter', model: 'm', credentialRef: 'db-key' })).toEqual(refused('fallback credentialRef names a key Kinfold keeps for itself'))
  expect(parse({ ...LOCAL, credentialRef: 'anthropic' })).toEqual(refused('fallback credentialRef names the key of another provider'))
  expect(parse({ provider: 'codex-cli', model: 'gpt-x', credentialRef: 'openrouter', endpoint: 'https://x.example.com' })).toMatchObject({ ok: true, value: { fallback: { provider: 'codex-cli', model: 'gpt-x', credentialRef: null } } })
})

test('parseSettingsPut tells an absent fallback from a removed one', () => {
  const absent = parseSettingsPut(MAIN)
  expect(absent.ok && 'fallback' in absent.value).toBe(false)
  expect(parseSettingsPut({ ...MAIN, fallback: null })).toMatchObject({ ok: true, value: { fallback: null } })
})

test('a main model and a fallback on one service are a 400, in one body or against the stored fallback', async () => {
  const together = await put({ ...MAIN, fallback: { provider: 'claude-cli', model: 'sonnet' } })
  expect(together.status).toBe(400)
  expect(await together.json()).toEqual({ error: SAME_SERVICE_FALLBACK })
  expect(await storedRows()).toEqual([])

  expect((await put({ ...MAIN, fallback: LOCAL })).status).toBe(200)
  const before = await storedRows()
  const main = { host: 'claude-code', provider: 'openai-compatible', model: 'llama3.2', endpoint: LOCAL.endpoint }
  const against = await put(main)
  expect(against.status).toBe(400)
  expect(await against.json()).toEqual({ error: SAME_SERVICE_FALLBACK })
  expect(await storedRows()).toEqual(before)
  expect((await put({ ...main, host: 'codex' })).status).toBe(200)
  expect((await put({ ...main, fallback: null })).status).toBe(200)
})

test('a save clears the failed safety check of a fallback CLI, named in the body or kept from before', () => {
  const temp = openTempStore('kinfold-fallback-safety-')
  try {
    const db = temp.store.db
    const handlers = settingsHandlers(db, () => T0, () => {})
    const main = { host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true } as const
    const fail = () => recordSafety(db, { provider: 'codex-cli', cliVersion: '1.0', binaryPath: '/bin/codex' }, 'failed', 'not_logged_in', T0)
    recordSafety(db, { provider: 'opencode-cli', cliVersion: '1.0', binaryPath: '/bin/opencode' }, 'failed', 'tool_attempt', T0)

    fail()
    expect(handlers.put({ ...main, fallback: { provider: 'codex-cli', model: 'gpt-x', credentialRef: null } }).ok).toBe(true)
    expect(listSafety(db).map((row) => row.provider)).toEqual(['opencode-cli'])

    fail()
    expect(handlers.put(main).ok).toBe(true)
    expect(listSafety(db).map((row) => row.provider)).toEqual(['opencode-cli'])
  } finally {
    temp.cleanup()
  }
})

test('the first row of an agent on the default copies the default\'s fallback when the body names none', () => {
  const temp = openTempStore('kinfold-inherited-fallback-')
  const { db } = temp.store
  const handlers = settingsHandlers(db, () => T0, () => {})
  const free = { provider: 'openrouter' as const, model: 'a/b:free', credentialRef: null }
  const main = { provider: 'claude-cli' as const, model: 'haiku', credentialRef: null, enabled: true }
  expect(handlers.put({ host: '*', ...main, fallback: free }).ok).toBe(true)
  const put = (host: string, change: object = {}) => {
    const saved = handlers.put({ host, ...main, ...change })
    return saved.ok ? saved.value.fallback ?? null : saved.error
  }
  expect(put('codex', { enabled: false })).toEqual(free)
  // Its own row now: what that row holds stays.
  expect(put('codex', { fallback: null })).toBeNull()
  expect(put('codex')).toBeNull()
  expect(put('claude-code', { fallback: null })).toBeNull()
  // A main model on that service cannot have it, and that is no reason to refuse the save.
  expect(put('opencode', { provider: 'openrouter', model: 'x/y' })).toBeNull()
  temp.cleanup()
})

test('a save, or Check again, ends the wait of an unfinished safety check of the CLIs it names', () => {
  const temp = openTempStore('kinfold-unfinished-check-')
  const retried: string[] = []
  const handlers = settingsHandlers(temp.store.db, () => T0, () => {}, () => ({ probeFailures: () => [], retryCheck: (provider) => void retried.push(provider) }))
  const main = { host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true } as const
  expect(handlers.put(main).ok).toBe(true)
  expect(retried).toEqual([])
  expect(handlers.put({ ...main, fallback: { provider: 'codex-cli', model: 'gpt-x', credentialRef: null } }).ok).toBe(true)
  handlers.recheck('opencode-cli')
  expect(retried).toEqual(['codex-cli', 'opencode-cli'])
  temp.cleanup()
})

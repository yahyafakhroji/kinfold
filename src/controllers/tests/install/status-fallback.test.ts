import { afterEach, expect, test } from 'bun:test'
import { recordSafety } from '../../../resources/store/observer-safety-store'
import { upsertObserverSettings } from '../../../resources/store/observer-settings-store'
import { finishRun, startRun } from '../../../resources/store/observer-store'
import { T0, openTempStore, seedSession } from '../../../resources/tests/observer/test-support'
import { observerSettingsView } from '../../daemon/settings-route'
import { EXIT_OK, install } from '../../install/install'
import { status, statusMark } from '../../install/status'
import { runFramed } from '../../install/prompt/frame'
import { fakeTerminal } from './prompt/fake-terminal'
import { type FakeWorld, YES, createWorld } from './test-support'

let world: FakeWorld | null = null
afterEach(async () => {
  await world?.cleanup()
  world = null
})

const LOCAL = { provider: 'openai-compatible', model: 'qwen2.5:7b', credentialRef: null, endpoint: 'http://127.0.0.1:11434/v1' }
const LABEL = 'Local model (Ollama) · qwen2.5:7b'
const BACKOFF_LINE = 'claude-cli has failed 1 time since 2026-12-22 14:59: rate_limited (a usage limit); retrying at 2026-12-22 15:00'
const BACKOFF = { provider: 'claude-cli', errorClass: 'rate_limited', failures: 1, since: 0, retryAt: 0, line: BACKOFF_LINE }
const IN_USE = `claude-cli is out of usage (rate_limited); Kinfold tries it again at 2026-12-22 15:00. Until it answers, summaries go to ${LABEL}`

const agent = (host: string, change: Record<string, unknown> = {}) =>
  ({ host, settings: { provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, source: 'host', ...change } })
const inUse = (host: string) => ({ host, main: 'claude-cli', fallback: LABEL, retryAt: 0, line: IN_USE })

/** Status output against a daemon that answers /observer/settings with `view`. */
async function statusWith(view: Record<string, unknown>): Promise<FakeWorld> {
  const w = createWorld({ claudeVersion: '2.1.310 (Claude Code)', opencodeVersion: 'opencode v2.1.4', keychainRefs: ['openrouter'] })
  world = w
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  const realFetch = w.env.fetch
  w.env.fetch = async (url, init) => {
    if (new URL(url).pathname !== '/observer/settings') return realFetch(url, init)
    return new Response(JSON.stringify({ rows: [], effective: [], backoff: [], ...view }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  w.out.length = 0
  await status(w.env)
  return w
}

const observerOutput = (w: FakeWorld): string[] => w.out.filter((line) => /^\s+(claude-code|codex|opencode): (claude-cli|off)|observer (fallback|backing)/.test(line))

test('status names each agent\'s fallback before the source, and one it cannot use', async () => {
  const problem = 'the fallback uses the same service as the main model; pick another service, or none'
  const w = await statusWith({
    effective: [
      agent('claude-code', { fallback: LOCAL }),
      agent('codex', { schedule: 'save', fallbackProblem: problem }),
      agent('opencode', { enabled: false, fallback: LOCAL }),
    ],
  })
  expect(observerOutput(w)).toEqual([
    `  claude-code: claude-cli/haiku; falls back to ${LABEL}; source host`,
    `  codex: claude-cli/haiku; save mode; fallback cannot be used (${problem}); source host`,
    '  opencode: off (capture only); source host',
  ])
})

test('a fallback in use follows the agents and stands in for the backoff line', async () => {
  const w = await statusWith({
    effective: [agent('claude-code', { fallback: LOCAL }), agent('opencode', { enabled: false })],
    backoff: [BACKOFF],
    fallbacks: [inUse('claude-code')],
  })
  expect(observerOutput(w)).toEqual([
    `  claude-code: claude-cli/haiku; falls back to ${LABEL}; source host`,
    '  opencode: off (capture only); source host',
    `  observer fallback in use (claude-code): ${IN_USE}`,
  ])
})

test('agents on the same fallback share one line, and another fallback has its own', async () => {
  const other = { ...inUse('opencode'), line: `${IN_USE} (other)` }
  const w = await statusWith({ effective: [], backoff: [], fallbacks: [inUse('claude-code'), other, inUse('codex')] })
  expect(observerOutput(w)).toEqual([`  observer fallback in use (claude-code, codex): ${IN_USE}`, `  observer fallback in use (opencode): ${IN_USE} (other)`])
})

test('the backoff line stays while another agent on that provider has no fallback in use', async () => {
  const w = await statusWith({
    effective: [agent('claude-code', { fallback: LOCAL }), agent('codex')],
    backoff: [BACKOFF],
    fallbacks: [inUse('claude-code')],
  })
  expect(observerOutput(w).slice(2)).toEqual([`  observer fallback in use (claude-code): ${IN_USE}`, `  observer backing off: ${BACKOFF_LINE}`])
})

test('a backing off provider that no agent uses as its main model keeps its line', async () => {
  const w = await statusWith({ effective: [], backoff: [BACKOFF], fallbacks: [] })
  expect(observerOutput(w)).toEqual([`  observer backing off: ${BACKOFF_LINE}`])
})

test('a daemon that sends no fallbacks list prints as before', async () => {
  const w = await statusWith({ effective: [agent('claude-code')], backoff: [BACKOFF] })
  expect(observerOutput(w)).toEqual(['  claude-code: claude-cli/haiku; source host', `  observer backing off: ${BACKOFF_LINE}`])
})

test('status asks the key store about the fallback\'s key as well as the main one', async () => {
  const w = await statusWith({
    effective: [agent('claude-code', { fallback: { provider: 'openai-api', model: 'm', credentialRef: null } })],
  })
  expect(w.out).toContain('keychain openai: missing')
  expect(w.out).toContain('keychain openrouter: present')
})

test('a fallback in use and a fallback that cannot be used are marked as warnings', () => {
  expect(statusMark(`  observer fallback in use (claude-code): ${IN_USE}`)).toBe('warn')
  expect(statusMark('  codex: claude-cli/haiku; fallback cannot be used (x); source host')).toBe('warn')
  expect(statusMark(`  codex: claude-cli/haiku; falls back to ${LABEL}; source host`)).toBe('none')
})

test('a fallback the safety gate has stopped leaves the ordinary backoff line', async () => {
  const temp = openTempStore('kinfold-status-blocked-')
  try {
    upsertObserverSettings(temp.store.db, { host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, fallback: { provider: 'codex-cli', model: 'gpt-5-mini', credentialRef: null } }, T0)
    const session = seedSession(temp.store, 'claude-code', 's1')
    const id = startRun(temp.store.db, { sessionId: session, host: 'claude-code', provider: 'claude-cli', model: 'haiku', eventCount: 1, startedAt: T0 + 1_000 })
    finishRun(temp.store.db, id, 'failed', 'rate_limited: claude exited 1', T0 + 2_000)
    recordSafety(temp.store.db, { provider: 'codex-cli', cliVersion: '1.0', binaryPath: '/bin/codex' }, 'failed', 'safety_check_failed', T0)
    const view = observerSettingsView(temp.store.db, [], T0 + 20_000)
    expect(view.backoff).toHaveLength(1)
    const w = await statusWith({ ...view })
    expect(w.out.filter((line) => line.startsWith('  observer '))).toEqual([`  observer backing off: ${view.backoff[0]?.line}`])
  } finally {
    temp.cleanup()
  }
})

test('the claude-cli auth line covers an agent that only falls back to claude-cli', async () => {
  const main = { provider: 'codex-cli', model: 'gpt-5-mini' }
  const fallback = { provider: 'claude-cli', model: 'haiku', credentialRef: null }
  const authLines = async (change: Record<string, unknown>): Promise<string[]> => {
    const w = await statusWith({ effective: [agent('codex', { ...main, ...change })], claudeAuth: 'token' })
    await world?.cleanup()
    return w.out.filter((line) => line.startsWith('claude-cli auth:'))
  }
  expect(await authLines({ fallback })).toEqual(['claude-cli auth: a long-lived token from `claude setup-token`, kept in the key store'])
  expect(await authLines({ fallback, enabled: false })).toEqual([])
  expect(await authLines({})).toEqual([])
})

test('the framed view flags a missing key for the fallback of an agent that is here', async () => {
  const w = await statusWith({ effective: [agent('claude-code', { fallback: { provider: 'openai-api', model: 'm', credentialRef: null } })] })
  const term = fakeTerminal([])
  w.env = { ...w.env, terminal: term }
  expect(await runFramed(w.env, 'status', (env) => status(env))).toBe(EXIT_OK)
  expect(term.output().replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')).toContain('! keychain openai: missing')
})

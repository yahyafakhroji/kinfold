// The installer's view of the daemon: is something answering /health on the
// port daemon.json names (or the default port), and the authenticated GET and
// PUT on /observer/settings. The installer never opens the database; a
// settings change goes through the daemon like the dashboard's will.

import { SAME_SERVICE_FALLBACK } from '../../resources/observer/settings'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEmbeddingSettings, type EmbeddingSettings } from '../../resources/vectors/embedding-settings'
import { isRecord } from '../../system/contract/event'
import { DEFAULT_PORT } from '../daemon/port'
import { readDaemonEndpoint } from '../../resources/daemon-info/daemon-info'
import type { ObserverSettingsView } from '../daemon/settings-route'
import type { DisplayChange } from '../../resources/store/display-settings'
import type { ObserverSettingsInput } from '../../resources/store/observer-settings-store'
import { DAEMON_INFO_FILE } from '../../resources/store/data-dir'
import type { InstallEnv } from '../../resources/install-plan/env'
import type { ServiceControl } from '../../resources/install-plan/ports'
import { DIRECT } from '../../system/http/direct'

const HEALTH_TIMEOUT_MS = 1_000
const REQUEST_TIMEOUT_MS = 5_000
const HEALTH_POLL_MS = 250
const RUNNING_CHECK_MS = 5_000

/** A large store keeps a started daemon from answering while it drains the spool, runs observers and rebuilds packs. */
export const START_WAIT_MS = 180_000
export const START_PROGRESS_MS = 15_000

export interface DaemonInfoFile {
  pid: number | null
  port: number
}

/**
 * hmacMode: master, legacy or degraded; null from a daemon too old to report it.
 * vectorSearch: whether sqlite-vec loaded; absent from a daemon before vector search.
 * pid: the daemon's own process id; absent from a daemon before it reported one.
 */
export type Health = { up: true; version: string; schemaVersion: number; hmacMode: string | null; vectorSearch?: 'on' | 'off'; pid?: number } | { up: false; reason: string }

/** daemon.json's pid and port; the default port when the file is missing or unreadable. */
export function readDaemonInfo(dataDir: string): DaemonInfoFile {
  const path = join(dataDir, DAEMON_INFO_FILE)
  try {
    const info: unknown = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
    if (!isRecord(info)) return { pid: null, port: DEFAULT_PORT }
    const port = typeof info.port === 'number' && Number.isInteger(info.port) && info.port > 0 ? info.port : DEFAULT_PORT
    return { pid: typeof info.pid === 'number' ? info.pid : null, port }
  } catch {
    return { pid: null, port: DEFAULT_PORT }
  }
}

export async function checkHealth(env: InstallEnv, port: number): Promise<Health> {
  try {
    const response = await env.fetch(`http://127.0.0.1:${port}/health`, { ...DIRECT, signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) })
    if (response.status !== 200) return { up: false, reason: `health answered ${response.status}` }
    const body: unknown = await response.json()
    if (!isRecord(body) || body.ok !== true) return { up: false, reason: 'health body is not ours' }
    const hmacMode = typeof body.hmacMode === 'string' ? body.hmacMode : null
    const vectorSearch = body.vectorSearch
    const vectors: { vectorSearch?: 'on' | 'off' } = vectorSearch === 'on' || vectorSearch === 'off' ? { vectorSearch } : {}
    const pid: { pid?: number } = typeof body.pid === 'number' && Number.isInteger(body.pid) && body.pid > 0 ? { pid: body.pid } : {}
    return { up: true, version: String(body.version), schemaVersion: Number(body.schemaVersion), hmacMode, ...vectors, ...pid }
  } catch (error: unknown) {
    return { up: false, reason: `nothing answers on 127.0.0.1:${port} (${error instanceof Error ? error.name : 'error'})` }
  }
}

/** Polls the port daemon.json names until /health answers `up` as wanted, or the timeout passes. */
export async function waitForHealth(env: InstallEnv, wantUp: boolean, timeoutMs: number): Promise<boolean> {
  const deadline = env.now() + timeoutMs
  for (;;) {
    const health = await checkHealth(env, readDaemonInfo(env.dataDir).port)
    if (health.up === wantUp) return true
    if (env.now() >= deadline) return false
    await env.sleep(HEALTH_POLL_MS)
  }
}

export type StartWait = { ok: true; waitedMs: number } | { ok: false; reason: 'timeout' | 'not-running' }

async function serviceStopped(service: ServiceControl | null): Promise<boolean> {
  if (service === null) return false
  try {
    return !(await service.isRunning())
  } catch {
    return false
  }
}

/**
 * Waits for /health after a start. A progress line every START_PROGRESS_MS says
 * what the daemon is busy with. The wait ends early when the OS no longer has
 * the service loaded, since nothing will answer then; the timeout stays as the
 * backstop for a service that stays loaded but keeps exiting.
 */
export async function waitForStart(env: InstallEnv, service: ServiceControl | null, timeoutMs: number = START_WAIT_MS): Promise<StartWait> {
  const startedAt = env.now()
  let nextProgress = START_PROGRESS_MS
  let nextRunningCheck = RUNNING_CHECK_MS
  for (;;) {
    const waitedMs = env.now() - startedAt
    const health = await checkHealth(env, readDaemonInfo(env.dataDir).port)
    if (health.up) return { ok: true, waitedMs: env.now() - startedAt }
    if (waitedMs >= timeoutMs) return { ok: false, reason: 'timeout' }
    if (waitedMs >= nextRunningCheck) {
      nextRunningCheck = waitedMs + RUNNING_CHECK_MS
      if (await serviceStopped(service)) return { ok: false, reason: 'not-running' }
    }
    if (waitedMs >= nextProgress) {
      env.out(`still waiting for the daemon (${Math.floor(waitedMs / 1000)} s): it opens memory.db and reads the spool before it answers`)
      nextProgress += START_PROGRESS_MS
    }
    await env.sleep(HEALTH_POLL_MS)
  }
}

function authorized(env: Pick<InstallEnv, 'dataDir'>): { base: string; token: string } {
  const endpoint = readDaemonEndpoint(env.dataDir)
  if (endpoint === null) throw new Error('daemon.json or daemon.token is missing; the daemon is not running')
  return { base: `http://127.0.0.1:${endpoint.port}`, token: endpoint.token }
}

/** A local LLM is probed before embedding settings are saved, and its first answer can take a model load. */
const EMBEDDING_PUT_TIMEOUT_MS = 70_000

/** A GET with this install's token and the usual timeout. Throws when no daemon is recorded or the request fails. */
function daemonGet(env: Pick<InstallEnv, 'dataDir' | 'fetch'>, path: string): Promise<Response> {
  const { base, token } = authorized(env)
  return env.fetch(`${base}${path}`, { ...DIRECT, headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
}

/**
 * A PUT of a JSON body with this install's token. Anything but 200 throws
 * `PUT <label> answered <status>: <the daemon's message>`: the status and the
 * daemon's own field message, never the body that was sent.
 */
async function daemonPut(env: InstallEnv, path: string, body: unknown, label: string = path, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<void> {
  const { base, token } = authorized(env)
  const response = await env.fetch(`${base}${path}`, {
    ...DIRECT,
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (response.status === 200) return
  const answer: unknown = await response.json().catch(() => null)
  const detail = isRecord(answer) && typeof answer.error === 'string' ? `: ${answer.error}` : ''
  throw new Error(`PUT ${label} answered ${response.status}${detail}`)
}

/** The display switches a flag named (the recall line, the impact test). Throws with the HTTP status and the daemon's message. */
export function putDisplaySettings(env: InstallEnv, change: DisplayChange): Promise<void> {
  return daemonPut(env, '/data/display', change)
}

/** Throws with the HTTP status (401, 403, 400 ...) and the daemon's field message, never the body we sent. */
export async function putObserverSettings(env: InstallEnv, input: ObserverSettingsInput): Promise<void> {
  try {
    await daemonPut(env, '/observer/settings', input, `/observer/settings for ${input.host}`)
  } catch (error: unknown) {
    // A stored fallback install could not read may share the new main model's service; only the daemon sees the pair.
    if (!(error instanceof Error) || !error.message.endsWith(SAME_SERVICE_FALLBACK)) throw error
    throw new Error(`${error.message}; pass --observer-fallback ${input.host}=none, or name a fallback on another service`)
  }
}

/** The saved embedding settings, or null when no daemon answers or it is an older one without the route. */
export async function getEmbeddingSettings(env: InstallEnv): Promise<EmbeddingSettings | null> {
  try {
    const response = await daemonGet(env, '/embedding/settings')
    if (response.status !== 200) return null
    const body: unknown = await response.json()
    if (!isRecord(body) || !isRecord(body.settings)) return null
    const parsed = parseEmbeddingSettings(body.settings)
    return parsed.ok ? { ...parsed.value, llmDims: typeof body.settings.llmDims === 'number' ? body.settings.llmDims : null } : null
  } catch {
    return null
  }
}

/** Saves the embedding provider; the daemon checks a local LLM answers before it saves. Throws with the status and the daemon's message. */
export function putEmbeddingSettings(env: InstallEnv, settings: EmbeddingSettings): Promise<void> {
  return daemonPut(env, '/embedding/settings', settings, '/embedding/settings', EMBEDDING_PUT_TIMEOUT_MS)
}

export type SettingsRead = { ok: true; view: ObserverSettingsView } | { ok: false; reason: string }

export async function getObserverSettings(env: InstallEnv): Promise<SettingsRead> {
  try {
    const response = await daemonGet(env, '/observer/settings')
    if (response.status === 404) return { ok: false, reason: 'the running daemon is an older build without /observer/settings' }
    if (response.status !== 200) return { ok: false, reason: `GET /observer/settings answered ${response.status}` }
    const body: unknown = await response.json()
    if (!isRecord(body) || !Array.isArray(body.rows) || !Array.isArray(body.effective)) return { ok: false, reason: 'unexpected settings body' }
    return { ok: true, view: body as unknown as ObserverSettingsView }
  } catch (error: unknown) {
    return { ok: false, reason: error instanceof Error ? error.message : 'request failed' }
  }
}

/**
 * How long the daemon has gone without an agent, an MCP client or the
 * dashboard reaching it (GET /update/quiet); null when it cannot say: no
 * daemon, an older one, or no answer in time. The question itself does not
 * count as activity.
 */
export async function getQuietForMs(env: InstallEnv): Promise<number | null> {
  try {
    const response = await daemonGet(env, '/update/quiet')
    if (response.status !== 200) return null
    const body: unknown = await response.json()
    const quietFor = isRecord(body) ? body.quietForMs : undefined
    return typeof quietFor === 'number' && Number.isFinite(quietFor) && quietFor >= 0 ? quietFor : null
  } catch {
    return null
  }
}

/** A merge as GET /projects lists it. */
interface MergeView {
  from: string
  into: string
  reason: string
}

/** An entry of another shape (an older or newer daemon) is left out, not printed as "undefined". */
const isMergeView = (value: unknown): value is MergeView => isRecord(value) && typeof value.from === 'string' && typeof value.into === 'string' && typeof value.reason === 'string'

/**
 * One line per project merge of the last day: one repo under two keys (a
 * renamed remote, a fork) became one project, and status says so. Empty when
 * there is none, or when the daemon is down or too old to say.
 */
export async function projectMergeLines(env: Pick<InstallEnv, 'dataDir' | 'fetch'>): Promise<string[]> {
  try {
    // Only the merges: a daemon from before this parameter ignores it and answers the whole list, which reads the same here.
    const response = await daemonGet(env, '/projects?merges=only')
    if (response.status !== 200) return []
    const body: unknown = await response.json()
    if (!isRecord(body) || !Array.isArray(body.merges)) return []
    return body.merges.filter(isMergeView).map((merge) => `project: merged ${merge.from} into ${merge.into} (${merge.reason === 'same-repo' ? 'same repo' : 'kinfold project merge'})`)
  } catch {
    return []
  }
}

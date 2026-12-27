// OpenCode V2 plugin body (2.x only). Capture handlers read
// OpenCode's events, write the spool, and hand nothing back, so OpenCode's own
// events and results are never changed. The nudge is not awaited; the spool
// write finishes before a handler returns.
// The one exception is ctx.session.hook("context"): it appends one text part
// holding the project's context pack to event.system, and never alters or
// removes the parts already there. The pack comes from the daemon only; a down
// daemon adds nothing and the plugin never opens the store, so this bundle can
// load where SQLite is not available. The pack is cached once the daemon
// answers; a miss is not cached and is retried on a later request after 30 s,
// so a daemon that comes back is used. At most once per 30 s per session it
// also asks for the prompt-time delta and keeps it with the pack
// (context-injector.ts). A new prompt asks at once and carries its text, for
// prompt-time related memory.
// Kept apart from opencode.ts because that file may export only { id, setup }.
// Under the observer (KINFOLD_OBSERVER=1) setup registers nothing, so an observer
// process can never feed events back into the store.

import type { NormalizedEvent } from '../../system/contract/event'
import { type OpenCodeContext, OPENCODE_HOST, createOpenCodeBusMapper, normalizeOpenCodePrompt, normalizeOpenCodeToolAfter } from '../adapters/opencode'
import { defaultAdapterContext } from '../adapters/context'
import { recordedHostVersion } from '../adapters/host-version'
import { DAEMON_ONLY_TIMEOUT_MS, fetchDaemonContext } from '../../resources/context/daemon'
import { readPause } from '../../resources/context/pause-file'
import type { ContextRequest, ContextResult } from '../../resources/context/types'
import { isObserverProcess } from '../../resources/observer/env'
import { resolveDataDir } from '../../resources/store/data-dir'
import { recent, recentlySeen } from '../adapters/recency'
import { createContextInjector } from './context-injector'
import { createPluginRecorder } from './recorder'
import { errorMessage } from '../../system/errors'

export const OPENCODE_PLUGIN_ID = 'kinfold'

type Handler = (event: unknown) => void
type AsyncHandler = (event: unknown) => void | Promise<void>

/** The slice of OpenCode's setup context this plugin touches; typed structurally so no OpenCode package is needed. */
export interface OpenCodeSetupContext {
  location: { directory: string }
  tool: { hook: (name: 'execute.after', handler: Handler) => unknown }
  session: { hook: (name: 'prompt' | 'context' | 'compaction', handler: AsyncHandler) => unknown }
  event: { subscribe: (listener: Handler) => unknown }
}

export interface OpenCodePlugin {
  id: string
  setup: (ctx: OpenCodeSetupContext) => void
}

export type ContextFetcher = (request: ContextRequest) => Promise<ContextResult | null>

export interface OpenCodePluginOptions {
  dataDir?: () => string
  /** The agent this plugin file was written for; OpenCode when absent. */
  host?: () => string | undefined
  log?: (line: string) => void
  env?: Readonly<Record<string, string | undefined>>
  /** Test seam; the default asks the daemon only, with no read of the store. */
  fetchContext?: ContextFetcher
  /** Test seam; the default is the process-wide registry on globalThis. */
  sessionOwners?: Map<string, string>
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value
}

const MAX_OWNED_SESSIONS = 256
const OWNERS_KEY = Symbol.for('shared-agent-memory.opencode.session-owners')

/**
 * One registry per process, on globalThis: a session started under the old
 * plugin code was still captured once after an edit without a service restart,
 * so instances can load separate copies of this module, and a module-level
 * map would not be shared between them.
 */
function processSessionOwners(): Map<string, string> {
  const holder = globalThis as { [OWNERS_KEY]?: Map<string, string> }
  holder[OWNERS_KEY] ??= new Map()
  return holder[OWNERS_KEY]
}

/** Returns true when the instance `instanceId` must ignore the envelope. */
export type InstanceFilter = (envelope: unknown, instanceId: string) => boolean

function sessionIdOf(envelope: unknown): string | undefined {
  if (typeof envelope !== 'object' || envelope === null || !('data' in envelope)) return undefined
  const data = envelope.data
  return typeof data === 'object' && data !== null && 'sessionID' in data && typeof data.sessionID === 'string' ? data.sessionID : undefined
}

/**
 * OpenCode 2.1 runs setup once per workspace instance in one process (seen
 * live: six setups for three directories, two per directory), and the bus is
 * shared, so every instance sees every envelope. The first instance to see an
 * envelope for a session owns that session, and only the owner maps it.
 * Matching on the envelope's directory lost session.created for a directory
 * opened for the first time: its instance subscribes only after the event, so
 * every instance that saw it was another directory's. The mapper takes cwd from
 * the envelope, so the owner's own directory does not matter.
 */
export function createInstanceFilter(owners: Map<string, string> = new Map()): InstanceFilter {
  const own = (sessionId: string, instanceId: string): void => {
    if (owners.size >= MAX_OWNED_SESSIONS) {
      const oldest = owners.keys().next().value
      if (oldest !== undefined) owners.delete(oldest)
    }
    owners.set(sessionId, instanceId)
  }
  return (envelope, instanceId) => {
    const sessionId = sessionIdOf(envelope)
    if (sessionId === undefined) return false
    const owner = recent(owners, sessionId)
    if (owner === undefined) {
      own(sessionId, instanceId)
      return false
    }
    return owner !== instanceId
  }
}

/**
 * OpenCode publishes session.created for a directory it opens for the first
 * time before that directory's instance subscribes (seen live after a service
 * restart: the only instance never saw it). So the first envelope of a session
 * this instance owns, of any type, is preceded by a synthetic session.created
 * at the same bus time and location. A real one arriving later is dropped by
 * the mapper's once-per-session start.
 */
export function createStartSynthesizer(): (envelope: unknown) => unknown | null {
  const seen = new Set<string>()
  return (envelope) => {
    const sessionId = sessionIdOf(envelope)
    if (sessionId === undefined || recentlySeen(seen, sessionId)) return null
    if (seen.size >= MAX_OWNED_SESSIONS) {
      const oldest = seen.values().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    seen.add(sessionId)
    const record = envelope as { type?: unknown; created?: unknown; location?: unknown }
    if (record.type === 'session.created') return null
    return { type: 'session.created', created: record.created, location: record.location, data: { sessionID: sessionId } }
  }
}

const isReply = (envelope: unknown): boolean => typeof envelope === 'object' && envelope !== null && 'type' in envelope && envelope.type === 'session.text.ended'

/** subscribe() may take a listener or hand back a stream; both reach the same handler. */
async function drainStream(stream: AsyncIterable<unknown>, handler: Handler): Promise<void> {
  for await (const envelope of stream) handler(envelope)
}

export function createOpenCodePlugin(options: OpenCodePluginOptions = {}): OpenCodePlugin {
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`))
  const ignoreForInstance = createInstanceFilter(options.sessionOwners ?? processSessionOwners())

  const setup = (ctx: OpenCodeSetupContext): void => {
    if (isObserverProcess(options.env ?? process.env)) return
    const dataDir = (options.dataDir ?? (() => resolveDataDir()))()
    const host = options.host?.() ?? OPENCODE_HOST
    // host_version: session.created's data.version per session, else the installer's record, read once per setup.
    const context: OpenCodeContext = {
      ...defaultAdapterContext(recordedHostVersion(dataDir, host)),
      host,
      directory: ctx.location.directory,
      sessionVersions: new Map(),
    }

    const recorder = createPluginRecorder({ dataDir, onNudgeSkipped: (reason, events) => log(`kinfold-opencode: ${events} event(s) spooled, nudge skipped: ${reason}`) })
    const record = (event: NormalizedEvent | null): void => {
      if (event === null) return
      try {
        recorder.record(event)
      } catch (error: unknown) {
        log(`kinfold-opencode: event ${event.eventId} not captured: ${errorMessage(error)}`)
      }
    }
    const guarded = (map: (input: unknown) => NormalizedEvent | null): Handler => (input) => {
      try {
        record(map(input))
      } catch (error: unknown) {
        log(`kinfold-opencode: event skipped: ${errorMessage(error)}`)
      }
    }

    const fetcher: ContextFetcher = options.fetchContext
      ?? ((request) => fetchDaemonContext(dataDir, request, { timeoutMs: DAEMON_ONLY_TIMEOUT_MS, log: (line) => log(`kinfold-opencode: ${line}`) }))
    const isPaused = (): boolean => readPause(dataDir) !== null
    const injector = createContextInjector({ host, cwd: ctx.location.directory, fetch: fetcher, log, isPaused })

    ctx.tool.hook('execute.after', guarded((input) => normalizeOpenCodeToolAfter(input, context)))
    const capturePrompt = guarded((input) => normalizeOpenCodePrompt(input, context))
    // One handler per hook name: the prompt is captured, and kept for the next request's related memory.
    ctx.session.hook('prompt', (input) => {
      injector.onPrompt(input)
      capturePrompt(input)
    })
    ctx.session.hook('context', injector.onContext)
    ctx.session.hook('compaction', injector.onCompaction)
    const mapBus = createOpenCodeBusMapper(context)
    const instanceId = crypto.randomUUID()
    const startFor = createStartSynthesizer()
    const mapOne = guarded(mapBus)
    const onBus: Handler = (envelope) => {
      if (ignoreForInstance(envelope, instanceId)) return
      // The mapper keeps a reply for the turn's end, which may come after a resume.
      if (isReply(envelope) && isPaused()) return
      const start = startFor(envelope)
      if (start !== null) mapOne(start)
      mapOne(envelope)
    }
    const subscription = ctx.event.subscribe(onBus)
    if (isAsyncIterable(subscription)) {
      drainStream(subscription, onBus).catch((error: unknown) => log(`kinfold-opencode: event stream ended: ${errorMessage(error)}`))
    }
  }

  return { id: OPENCODE_PLUGIN_ID, setup }
}

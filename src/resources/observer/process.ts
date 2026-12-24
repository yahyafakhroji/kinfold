// One observer batch for one session: claim its retryable events, call the
// runner its host's settings name, validate the reply, store the result. Any
// failure (bad settings, missing credential, missing CLI, non-zero exit, bad
// JSON) is recorded on the run. The only switch to another provider is to the
// fallback the person named, only while the main one waits on a usage limit,
// and the run row and log line say so. A failure of the provider as a whole
// sends the events back to pending and backs the provider off; a failure of
// this batch alone makes its events failed-and-retryable.
// Logs carry ids, counts, durations, provider/model and error class only.

import { randomBytes } from 'node:crypto'
import { type MarkerKey, UNKEYED_EPOCH } from '../redaction/redact'
import type { Database } from '../sqlite/types'
import {
  MAX_FALLBACK_ATTEMPTS,
  type ObserverSession,
  finishRun,
  getObserverSession,
  markDone,
  markFailed,
  markPendingAgain,
  markProcessing,
  markSkipped,
  retryableEvents,
  startRun,
} from '../store/observer-store'
import { recordActivity } from '../store/activity-store'
import { setRunUsage } from '../store/impact-reads'
import { repeatedPromptNumbers } from '../store/summary-share'
import { dropEchoes, injectedObservations, linkableIds } from './injected'
import { parseObserverOutput } from './parse'
import { DEFAULT_PROMPT_LIMITS, type PromptLimits, buildObserverPrompt } from './prompt'
import type { RunnerFactory } from './runners'
import { providerBackoff, returnsToPending } from './backoff'
import { FALLBACK_CLASS } from './fallback'
import type { SafetyGate } from './safety-gate'
import { fallbackSettings, resolveObserverSettings, settingsFingerprint } from './settings'
import { toSourceEvent } from './sources'
import { type CliProbe, ObserverError, type ObserverEvent, type ObserverSettings, type RunnerUsage, toObserverError } from './types'
import { type WriteCounts, writeBatchResult } from './write'

export const MAX_BATCH_EVENTS = 50

export interface ProcessDeps {
  db: Database
  runnerFor: RunnerFactory
  now?: () => number
  log?: (line: string) => void
  limits?: PromptLimits
  /** The safety gate for CLI login observers. Without it, no batch is gated. */
  safety?: SafetyGate
  /** The daemon's marker key, for secrets the model restated. Without it they are still replaced, under a throwaway key. */
  marker?: () => MarkerKey
}

const throwawayMarker = (): MarkerKey => ({ hmacKey: randomBytes(32).toString('hex'), epoch: UNKEYED_EPOCH })

export type BatchOutcome =
  | { status: 'idle' }
  | { status: 'disabled' }
  /** The safety gate stopped this observer: no run, events untouched. */
  | { status: 'blocked'; errorClass: string }
  /** The provider keeps failing and waits until retryAt: no run, events untouched. */
  | { status: 'backoff'; provider: string; errorClass: string; failures: number; retryAt: number }
  | { status: 'skipped'; events: number }
  | ({ status: 'succeeded'; runId: number; events: number; echoes: number; droppedRelations: number } & WriteCounts)
  | { status: 'failed'; runId: number; events: number; errorClass: string }

type SettingsChoice = { ok: true; settings: ObserverSettings } | { ok: false; error: ObserverError }

function chooseSettings(db: Database, host: string): SettingsChoice {
  try {
    return { ok: true, settings: resolveObserverSettings(db, host) }
  } catch (error: unknown) {
    return { ok: false, error: toObserverError(error) }
  }
}

function claim(db: Database, route: Route, batch: readonly ObserverEvent[], now: number): number {
  const { session, choice, fallbackFor } = route
  return db.transaction(() => {
    markProcessing(db, batch.map((event) => event.eventId))
    return startRun(db, {
      sessionId: session.id,
      host: session.host,
      provider: providerOf(choice),
      model: choice.ok ? choice.settings.model : 'unresolved',
      eventCount: batch.length,
      startedAt: now,
      fallbackFor,
    })
  })()
}

function recordFailure(db: Database, runId: number, batch: readonly ObserverEvent[], error: ObserverError, now: number): void {
  db.transaction(() => {
    const ids = batch.map((event) => event.eventId)
    if (returnsToPending(error.errorClass)) markPendingAgain(db, ids)
    else markFailed(db, ids, now)
    finishRun(db, runId, 'failed', `${error.errorClass}: ${error.detail}`, now)
  })()
}

async function observe(deps: ProcessDeps, choice: SettingsChoice, prompt: ReturnType<typeof buildObserverPrompt>, checked: CliProbe | undefined): Promise<{ text: string; model: string; usage: RunnerUsage | undefined }> {
  if (!choice.ok) throw choice.error
  const result = await deps.runnerFor(choice.settings).run(prompt, checked)
  return { text: result.text, model: result.model, usage: result.usage }
}

function describe({ session, choice, fallbackFor }: Route, outcome: BatchOutcome, ms: number, retryAt: number | null): string {
  const who = choice.ok ? `provider=${choice.settings.provider} model=${choice.settings.model}` : 'provider=unresolved'
  const standIn = fallbackFor === null ? '' : ` fallback=1 main=${fallbackFor} main_error=${FALLBACK_CLASS}`
  const head = `observer session=${session.id} host=${session.host} ${who}${standIn}`
  if (outcome.status === 'succeeded') {
    return `${head} run=${outcome.runId} events=${outcome.events} status=succeeded observations=${outcome.observations} echoes=${outcome.echoes} inserted=${outcome.inserted} downgraded=${outcome.downgraded} summary=${outcome.summary} links=${outcome.links} contradicted=${outcome.contradicted} relations_dropped=${outcome.droppedRelations} ms=${ms}`
  }
  if (outcome.status === 'failed') {
    const retry = retryAt === null ? '' : ` retry_at=${new Date(retryAt).toISOString()}`
    return `${head} run=${outcome.runId} events=${outcome.events} status=failed error=${outcome.errorClass}${retry} ms=${ms}`
  }
  return `${head} status=${outcome.status}`
}

interface PendingBatch {
  session: ObserverSession
  candidates: ObserverEvent[]
}

/** The events a batch may take and the settings of the model that gets them. */
interface Route extends PendingBatch {
  choice: SettingsChoice
  /** The main provider the fallback stands in for; null when the main model runs. */
  fallbackFor: string | null
}

/** A route the gate let through, with the CLI build it passed, if the provider is one. */
interface GatedRoute extends Route {
  checked?: CliProbe
}

/** The session and its retryable events, or the outcome when there is nothing to observe. */
function pendingBatch(db: Database, sessionId: number, now: number): PendingBatch | BatchOutcome {
  const session = getObserverSession(db, sessionId)
  const candidates = session === null ? [] : retryableEvents(db, sessionId, now, MAX_BATCH_EVENTS)
  if (session === null || candidates.length === 0) return { status: 'idle' }
  // Only session_start / session_end: nothing could be cited, so no model call.
  if (candidates.every((event) => toSourceEvent(event) === null)) {
    markDone(db, candidates.map((event) => event.eventId))
    return { status: 'skipped', events: candidates.length }
  }
  return { session, candidates }
}

const providerOf = (choice: SettingsChoice): string => (choice.ok ? choice.settings.provider : 'unresolved')

/**
 * Providers with a failing streak that have a batch in flight, per store.
 * Once a wait ends, one batch tries the provider; the others keep waiting, so
 * a round of parallel failures cannot add several to the count at once.
 */
const probing = new WeakMap<Database, Set<string>>()

function probesOf(db: Database): Set<string> {
  const known = probing.get(db)
  if (known !== undefined) return known
  const fresh = new Set<string>()
  probing.set(db, fresh)
  return fresh
}

/** The backoff outcome while this provider's wait lasts or another batch is trying it, else null. */
function backoffOf(db: Database, choice: SettingsChoice, now: number): Extract<BatchOutcome, { status: 'backoff' }> | null {
  const entry = providerBackoff(db, providerOf(choice))
  if (entry === null) return null
  if (entry.retryAt <= now && !probesOf(db).has(entry.provider)) return null
  return { status: 'backoff', provider: entry.provider, errorClass: entry.errorClass, failures: entry.failures, retryAt: entry.retryAt }
}

/**
 * Where the session's next batch goes right now: the main model, its fallback
 * while the main one waits on a usage limit, or the outcome when nothing runs.
 * Synchronous, so a claim made without an await in between acts on what it read.
 */
function routeBatch(db: Database, sessionId: number, now: number): Route | BatchOutcome {
  const pending = pendingBatch(db, sessionId, now)
  if ('status' in pending) return pending
  const main = chooseSettings(db, pending.session.host)
  if (main.ok && !main.settings.enabled) {
    // Off means capture only. What waited is closed here, so switching the observer back on never starts with a batch of old turns.
    markSkipped(db, sessionId)
    return { status: 'disabled' }
  }
  const mainWait = backoffOf(db, main, now)
  if (mainWait === null) return { ...pending, choice: main, fallbackFor: null }
  const fallback = main.ok ? fallbackSettings(main.settings) : null
  if (fallback === null || mainWait.errorClass !== FALLBACK_CLASS) return mainWait
  const choice: SettingsChoice = { ok: true, settings: fallback }
  const fallbackWait = backoffOf(db, choice, now)
  if (fallbackWait !== null) return fallbackWait
  const candidates = retryableEvents(db, sessionId, now, MAX_BATCH_EVENTS, MAX_FALLBACK_ATTEMPTS)
  // Nothing left that a summary could cite: the rest waits for the main model.
  if (candidates.every((event) => toSourceEvent(event) === null)) return mainWait
  return { session: pending.session, candidates, choice, fallbackFor: mainWait.provider }
}

function sameRoute(a: Route, b: Route): boolean {
  const key = ({ choice, fallbackFor }: Route): string => JSON.stringify([fallbackFor, choice.ok ? settingsFingerprint(choice.settings) : null])
  return key(a) === key(b)
}

/** Gate passes per batch before giving up to the next tick, if the route keeps changing during the checks. */
const MAX_GATE_PASSES = 3

/** A usage limit met by the safety check is the provider's, so it starts the same wait a batch would. No event was sent, so none is touched. */
function recordLimitedCheck(deps: ProcessDeps, route: Route, settings: ObserverSettings, at: number): void {
  const { session, fallbackFor } = route
  const runId = deps.db.transaction(() => {
    const id = startRun(deps.db, { sessionId: session.id, host: session.host, provider: settings.provider, model: settings.model, eventCount: 0, startedAt: at, fallbackFor })
    finishRun(deps.db, id, 'failed', `${FALLBACK_CLASS}: the safety check met a usage limit`, at)
    recordActivity(deps.db, { kind: 'observer-failed', at, host: session.host, projectKey: session.projectKey, sessionId: session.id, detail: FALLBACK_CLASS })
    return id
  })()
  deps.log?.(describe(route, { status: 'failed', runId, events: 0, errorClass: FALLBACK_CLASS }, 0, providerBackoff(deps.db, settings.provider)?.retryAt ?? null))
}

/**
 * The route, then the safety gate. The gate may run a planted check for
 * minutes, so after an ok the route is worked out again; a changed one goes
 * through the gate once more. So does the route after a check that met a
 * usage limit, which by then is the fallback or a wait.
 */
async function gated(deps: ProcessDeps, sessionId: number, now: () => number): Promise<GatedRoute | BatchOutcome> {
  let route = routeBatch(deps.db, sessionId, now())
  for (let pass = 0; pass < MAX_GATE_PASSES; pass += 1) {
    if ('status' in route || !route.choice.ok || deps.safety === undefined) return route
    const gate = await deps.safety.check(route.choice.settings)
    const isLimited = !gate.ok && gate.errorClass === FALLBACK_CLASS
    if (!gate.ok && !isLimited) return { status: 'blocked', errorClass: gate.errorClass }
    const again = routeBatch(deps.db, sessionId, now())
    if ('status' in again) return again
    const isSame = sameRoute(again, route)
    if (isSame && gate.ok) return { ...again, ...(gate.cli !== undefined ? { checked: gate.cli } : {}) }
    // Another batch that shared the check may have recorded it: the route then differs already.
    if (isSame) recordLimitedCheck(deps, route, route.choice.settings, now())
    route = isSame ? routeBatch(deps.db, sessionId, now()) : again
  }
  return { status: 'idle' }
}

export async function processSessionBatch(deps: ProcessDeps, sessionId: number): Promise<BatchOutcome> {
  const now = deps.now ?? Date.now
  const log = deps.log ?? (() => {})
  const ready = await gated(deps, sessionId, now)
  if ('status' in ready) return ready
  // Worked out again with no await before the claim: another batch may have started trying this provider meanwhile.
  const route = routeBatch(deps.db, sessionId, now())
  if ('status' in route) return route
  if (!sameRoute(route, ready)) return { status: 'idle' }
  const { session, candidates, choice } = route

  const known = injectedObservations(deps.db, sessionId)
  const repeats = repeatedPromptNumbers(deps.db, session.id, session.projectKey, candidates)
  const prompt = buildObserverPrompt(candidates, deps.limits ?? DEFAULT_PROMPT_LIMITS, known, repeats)
  const included = new Set(prompt.eventIds)
  const batch = candidates.filter((event) => included.has(event.eventId))
  const provider = providerOf(choice)
  const probes = probesOf(deps.db)
  const isProbe = providerBackoff(deps.db, provider) !== null
  if (isProbe) probes.add(provider)
  const startedAt = now()
  const runId = claim(deps.db, route, batch, startedAt)

  let outcome: BatchOutcome
  try {
    const reply = await observe(deps, choice, prompt, ready.checked)
    // Recorded as soon as the model answered: the tokens were spent whether or not its output then parses.
    setRunUsage(deps.db, runId, reply.usage)
    const parsed = parseObserverOutput(reply.text, prompt.eventIds, linkableIds(known, session.projectKey))
    if (!parsed.ok) throw new ObserverError('bad_output', parsed.error)
    const echo = dropEchoes(parsed.output.observations, known, batch, session.projectKey)
    const output = { ...parsed.output, observations: echo.kept, droppedObservations: parsed.output.droppedObservations + echo.echoes }
    const counts = writeBatchResult(deps.db, { runId, output, batch, session, model: reply.model, marker: (deps.marker ?? throwawayMarker)(), now: now() })
    outcome = { status: 'succeeded', runId, events: batch.length, echoes: echo.echoes, droppedRelations: output.droppedRelations, ...counts }
  } catch (error: unknown) {
    const failure = toObserverError(error)
    recordFailure(deps.db, runId, batch, failure, now())
    recordActivity(deps.db, { kind: 'observer-failed', at: now(), host: session.host, projectKey: session.projectKey, sessionId: session.id, detail: failure.errorClass })
    outcome = { status: 'failed', runId, events: batch.length, errorClass: failure.errorClass }
    // A tool ran during a normal batch: record it on the gate, which stops this observer.
    if (failure.errorClass === 'tool_attempt' && choice.ok && deps.safety !== undefined) await deps.safety.reportToolAttempt(choice.settings)
  } finally {
    if (isProbe) probes.delete(provider)
  }
  const retryAt = outcome.status === 'failed' ? providerBackoff(deps.db, providerOf(choice))?.retryAt ?? null : null
  log(describe(route, outcome, now() - startedAt, retryAt))
  return outcome
}

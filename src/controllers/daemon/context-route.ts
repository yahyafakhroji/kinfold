// POST /context in the daemon: resolve the project from cwd, build or match
// what the channel asks for (the pack, or the prompt-time delta), and record
// one injections row with how long that took (duration_ms, schema v6). The
// timer covers project resolution and the build or match, and stops before
// the injection write, so the number is what a host waits on, not our audit.
// A prompt that carries its text also gets related memory (prompt-context.ts), so
// the timer includes its wait on the embedding. Such an answer that took longer
// than its host waits (shownBudgetMs), counted from when the host sent the
// request, is recorded with late = 1: watch and
// Sessions show it, marked, and nothing else counts it as delivered, so the
// delta offers its new ids again with the next prompt. Showing a memory twice
// is the cheaper mistake than losing it to the session.
// Logs carry ids, counts and durations; never the text, the prompt or the cwd.

import { DAEMON_SHARE_MS } from '../../resources/context/client'
import { DAEMON_ONLY_TIMEOUT_MS } from '../../resources/context/daemon'
import { HOLDOUT_HOSTS, HOLDOUT_RATE } from '../../resources/context/holdout'
import { type LateMatches, createLateMatches, lookOnly } from '../../resources/context/late-matches'
import { type PreparedContext, prepareContext, recordServed } from '../../resources/context/packs'
import { type PromptContextDeps, createEmbedSlots, preparePromptContext } from '../../resources/context/prompt-context'
import { FIRST_SCREEN_ROWS, HELD_OUT_LINE, lateLine, recallLine } from '../../resources/context/recall-line'
import type { SearchTrace, TraceBuffer } from '../../system/debug/trace'
import { type ContextDisplay, type ContextRequest, type ContextResult, EMPTY_CONTEXT, type UpdateNotice } from '../../resources/context/types'
import { firstScreenFor, projectDisplayName, titlesFor } from '../../resources/store/context-store'
import { peekNotice, takeNotice } from '../update/notice'
import type { Database } from '../../resources/sqlite/types'
import type { ProjectKeyResolver } from '../../resources/store/project-key'
import { canonicalKey } from '../../resources/store/project-merge'
import { type ServedRelated, recordRelatedServed } from '../../resources/store/related-served-store'
import type { SemanticAnswer, SemanticRequest } from '../../resources/vectors/search'
import type { StoreReader } from '../../resources/workers/store-reader'

export interface ContextRouteDeps {
  db: Database
  projectKeyFor: ProjectKeyResolver
  log: (line: string) => void
  /** Where the prompt path's store reads run: the daemon's recall reader worker. Absent: on db, on this thread. */
  reads?: StoreReader
  /** Where the delta read runs, beside `reads`; absent: `reads`. */
  deltaReads?: StoreReader
  /** Where the debug trace's extra reads run; absent: `reads`. */
  traceReads?: StoreReader
  /** The daemon's vector search; absent or null means keyword matches only. */
  semantic?: ((request: SemanticRequest) => Promise<SemanticAnswer>) | null
  late?: LateMatches
  gate?: PromptContextDeps['gate']
  semanticDeadlineMs?: number
  now?: () => number
  /** Monotonic ms for the duration. */
  clock?: () => number
  /**
   * The opt-in impact test: `on` reads the setting, `pick` decides one prompt
   * (default: HOLDOUT_RATE at random). Absent means no prompt is ever held out.
   */
  holdout?: { on: () => boolean; pick?: () => boolean }
  /** Where update-check.json lives and which version is running; absent means no update notice. */
  /** Where `kinfold watch --debug` reads why each answer came out as it did; absent records nothing. */
  trace?: TraceBuffer
  updates?: { dataDir: string; version: string; envVars?: () => Readonly<Record<string, string | undefined>>; /** This daemon applies patch releases itself, so their notice is held back. */ canAutoUpdate?: boolean; platform?: NodeJS.Platform; arch?: string }
}

/** Past this the hook has likely aborted (it waits DAEMON_SHARE_MS, connection included). */
export const PROMPT_SERVE_BUDGET_MS = DAEMON_SHARE_MS - 20

export { HOLDOUT_HOSTS, HOLDOUT_RATE }

type Prepared = PreparedContext & { promptDetail: string; relatedText: string; relatedServed: ServedRelated[]; explain: () => Promise<SearchTrace | null> }

const NO_SEARCH = async (): Promise<null> => null
const NOTHING: Prepared = { ...EMPTY_CONTEXT, rebuilt: false, promptDetail: '', relatedText: '', relatedServed: [], explain: NO_SEARCH }

/** Titles and a header for the ids the answer carries; it adds no id of its own. */
function displayFor(deps: ContextRouteDeps, request: ContextRequest, projectKey: string, prepared: Prepared, heldOut: boolean): ContextDisplay {
  if (heldOut) return { heldOut: true }
  if (request.channel === 'prompt') {
    const titles = titlesFor(deps.db, prepared.observationIds)
    const related = new Set(prepared.relatedServed.map((line) => line.observationId))
    return { recalled: prepared.observationIds.map((id) => ({ id, title: titles.get(id) ?? '', part: related.has(id) ? 'related' as const : 'new' as const })) }
  }
  const firstScreen = firstScreenFor(deps.db, { projectKey, host: request.host, hostSessionId: request.hostSessionId, ids: prepared.observationIds, rows: FIRST_SCREEN_ROWS })
  return firstScreen === null ? {} : { firstScreen }
}

/**
 * Session start and OpenCode's first request carry the notice; prompt deltas never do.
 * It is marked shown only when the answer beat the host's wait: a slower one may
 * have been abandoned, and a notice nobody saw must come again next session.
 */
/** How long a host waits for the answer; an answer inside that was seen. OpenCode's plugin waits longer than the hooks do. */
export function shownBudgetMs(host: string): number {
  return host === 'opencode' ? DAEMON_ONLY_TIMEOUT_MS : PROMPT_SERVE_BUDGET_MS
}

export function updateNoticeFor(updates: ContextRouteDeps['updates'], request: ContextRequest, waitedMs: number, at: number): UpdateNotice | null {
  if (updates === undefined || request.channel === 'prompt') return null
  try {
    const env = updates.envVars?.() ?? process.env
    const context = { capable: updates.canAutoUpdate === true, now: at, ...(updates.platform !== undefined ? { platform: updates.platform } : {}), ...(updates.arch !== undefined ? { arch: updates.arch } : {}) }
    return waitedMs <= shownBudgetMs(request.host) ? takeNotice(updates.dataDir, request.host, updates.version, env, context) : peekNotice(updates.dataDir, request.host, updates.version, env, context)
  } catch {
    return null
  }
}

/** A release to install rides on the key every hook and plugin has always read; the newer kinds get their own, which an older reader ignores. */
export function noticeField(notice: UpdateNotice | null): Pick<ContextResult, 'updateNotice' | 'selfNotice'> {
  if (notice === null) return {}
  return notice.kind === undefined || notice.kind === 'available' ? { updateNotice: notice } : { selfNotice: notice }
}

interface Answered {
  request: ContextRequest
  projectKey: string
  prepared: Prepared
  at: number
  waitedMs: number
  late: boolean
  heldOut: boolean
}

async function traceEvent(deps: ContextRouteDeps, answered: Answered): Promise<Parameters<TraceBuffer['push']>[0]> {
  const { request, projectKey, prepared, at } = answered
  const base = { at, host: request.host, project: projectDisplayName(deps.db, projectKey) ?? projectKey, projectKey, hostSessionId: request.hostSessionId }
  const ids = prepared.observationIds
  const titles = titlesFor(deps.db, ids)
  const rows = ids.map((id) => ({ id, title: titles.get(id) ?? '' }))
  if (request.channel !== 'prompt') return { ...base, kind: 'start', rows, tokens: prepared.tokens }
  const related = new Set(prepared.relatedServed.map((line) => line.observationId))
  const recall = recallLine(ids, rows.map((row) => ({ ...row, part: related.has(row.id) ? 'related' as const : 'new' as const })))
  return {
    ...base,
    kind: 'prompt',
    hook: { ms: answered.waitedMs, budgetMs: shownBudgetMs(request.host), late: answered.late, heldOut: answered.heldOut },
    fresh: rows.filter((row) => !related.has(row.id)),
    search: await prepared.explain(),
    sent: { ids, tokens: prepared.tokens, line: answered.heldOut ? HELD_OUT_LINE : answered.late ? lateLine(recall) : recall },
  }
}

/**
 * On the next turn of the event loop, so the hook's answer is sent before
 * any of this runs: the prompt's clock never includes the trace. A failure
 * here costs the trace one event, never the answer.
 */
function traceLater(deps: ContextRouteDeps, trace: TraceBuffer, answered: Answered): void {
  setTimeout(() => {
    traceEvent(deps, answered)
      .then((event) => trace.push(event))
      .catch((error: unknown) => deps.log(`trace failed: ${error instanceof Error ? error.name : 'error'}`))
  }, 0)
}

/** A hub answering a paired device: the key the device resolved, and none of the hub's own update notices. */
export interface CentralAsk {
  projectKey: string
  /**
   * How long the device still waits for this answer, after its own share of
   * the hook's wait and the trip over the tailnet. The semantic half gets
   * that long, and an answer past it is recorded late: the device gave up on
   * it, so its memory is offered again with the next prompt.
   */
  budgetMs?: number
}

/**
 * How long the host has waited by now: from its own send time when it gave
 * one, since a request can wait for the daemon's thread before any timer here
 * starts. Only for a request from this machine: a device's clock is not the
 * hub's, so a hub goes by its own timer.
 */
export function waitedSince(request: ContextRequest, durationMs: number, at: number): number {
  return request.sentAt === undefined ? durationMs : Math.max(durationMs, at - request.sentAt)
}

/** What the prompt path keeps for itself after the semantic half: the delta, the write and the answer. */
const CENTRAL_SEMANTIC_MARGIN_MS = 20

export function contextHandler(deps: ContextRouteDeps): (request: ContextRequest, central?: CentralAsk) => Promise<ContextResult> {
  const now = deps.now ?? Date.now
  const clock = deps.clock ?? (() => performance.now())
  const prompt: PromptContextDeps = {
    db: deps.db,
    semantic: deps.semantic ?? null,
    late: deps.late ?? createLateMatches(),
    log: deps.log,
    slots: createEmbedSlots(),
    ...(deps.reads !== undefined ? { reads: deps.reads } : {}),
    ...(deps.deltaReads !== undefined ? { deltaReads: deps.deltaReads } : {}),
    ...(deps.traceReads !== undefined ? { traceReads: deps.traceReads } : {}),
    now,
    clock,
    ...(deps.gate !== undefined ? { gate: deps.gate } : {}),
    ...(deps.semanticDeadlineMs !== undefined ? { deadlineMs: deps.semanticDeadlineMs } : {}),
  }
  const prepare = async (request: ContextRequest, projectKey: string, at: number, startedAt: number, budgetMs?: number, from: PromptContextDeps = prompt): Promise<Prepared> => {
    if (request.channel !== 'prompt' || request.prompt === undefined) return { ...prepareContext(deps.db, request, projectKey, at), promptDetail: '', relatedText: '', relatedServed: [], explain: NO_SEARCH }
    const answer = await preparePromptContext(from, request, projectKey, at, startedAt, budgetMs === undefined ? undefined : Math.max(0, budgetMs - CENTRAL_SEMANTIC_MARGIN_MS))
    return { text: answer.text, observationIds: answer.observationIds, tokens: answer.tokens, rebuilt: false, relatedText: answer.relatedText, relatedServed: answer.relatedServed, explain: answer.explain,
      promptDetail: ` related=${answer.related} semantic=${answer.semantic} read=${answer.read} delta_ms=${answer.deltaMs} keyword_ms=${answer.keywordMs} related_ms=${answer.relatedMs}` }
  }
  /** The same matching as a normal prompt's, for one held out: what it finds is thrown away, so it must not take or park anything. */
  const look: PromptContextDeps = { ...prompt, late: lookOnly(prompt.late) }
  return async (request, central) => {
    const startedAt = clock()
    const at = now()
    // A key merged into another (a renamed remote, a fork) names that one: prompt, turn end, watch and Sessions show one project.
    const projectKey = canonicalKey(deps.db, central?.projectKey ?? deps.projectKeyFor(request.cwd).key)
    const keyMs = Math.round(clock() - startedAt)
    const waited = (durationMs: number): number => (central === undefined ? waitedSince(request, durationMs, now()) : durationMs)
    const isLate = (found: Prepared, waitedMs: number): boolean => request.prompt !== undefined && waitedMs > (central?.budgetMs ?? shownBudgetMs(request.host)) && found.observationIds.length > 0
    // Held out: nothing is given and no id is recorded, so new memory and parked hits still arrive with the next
    // prompt that is not held out. The match runs only to record whether there was memory to hold back.
    const heldOut = request.channel === 'prompt' && HOLDOUT_HOSTS.includes(request.host) && deps.holdout?.on() === true
      && (deps.holdout.pick ?? (() => Math.random() < HOLDOUT_RATE))()
    const memoryReady = async (): Promise<boolean | null> => {
      try {
        const found = await prepare(request, projectKey, at, startedAt, central?.budgetMs, look)
        return found.observationIds.length > 0 && !isLate(found, waited(Math.round(clock() - startedAt)))
      } catch (error: unknown) {
        deps.log(`held out look failed: ${error instanceof Error ? error.name : 'error'}`)
        return null
      }
    }
    const ready = heldOut && request.displayOnly !== true ? await memoryReady() : null
    const prepared = heldOut || request.displayOnly === true ? NOTHING : await prepare(request, projectKey, at, startedAt, central?.budgetMs)
    const durationMs = Math.round(clock() - startedAt)
    const waitedMs = waited(durationMs)
    const late = isLate(prepared, waitedMs)
    const injectionId = recordServed(deps.db, request, projectKey, prepared, at, durationMs, { relatedCount: prepared.relatedServed.length, heldOut, memoryReady: ready, late })
    // Labels only for lines the host got: an answer past its wait was never shown.
    if (injectionId !== null && !late) recordRelatedServed(deps.db, prepared.relatedServed, { projectKey, host: request.host, occurredAt: at })
    deps.log(`context host=${request.host} channel=${request.channel} injection=${injectionId ?? 'none'}${late ? ` late=1 waited_ms=${waitedMs}` : ''} ids=${prepared.observationIds.length}`
      + ` tokens=${prepared.tokens} rebuilt=${prepared.rebuilt}${prepared.promptDetail}${heldOut ? ` held_out=1 memory_ready=${ready === null ? 'unknown' : Number(ready)}` : ''} key_ms=${keyMs} ms=${durationMs}`)
    const notice = central === undefined ? updateNoticeFor(deps.updates, request, waitedMs, at) : null
    // A watcher starts from now, so with none connected an event could never be shown: none is built.
    if (deps.trace !== undefined && request.displayOnly !== true && deps.trace.watching(Date.now())) traceLater(deps, deps.trace, { request, projectKey, prepared, at, waitedMs, late, heldOut })
    return {
      text: prepared.text, observationIds: prepared.observationIds, tokens: prepared.tokens, ...(prepared.relatedText !== '' ? { relatedText: prepared.relatedText } : {}),
      display: displayFor(deps, request, projectKey, prepared, heldOut), ...noticeField(notice),
    }
  }
}

/** A device's recall: the hub's answer with this device's own update notice, since the hub never sends its own to a device. */
export function withOwnNotice(updates: NonNullable<ContextRouteDeps['updates']>, ask: (request: ContextRequest) => Promise<ContextResult>, now: () => number = Date.now): (request: ContextRequest) => Promise<ContextResult> {
  return async (request) => {
    const startedAt = performance.now()
    const answer = await ask(request)
    const at = now()
    const notice = updateNoticeFor(updates, request, waitedSince(request, Math.round(performance.now() - startedAt), at), at)
    return { ...answer, ...noticeField(notice) }
  }
}

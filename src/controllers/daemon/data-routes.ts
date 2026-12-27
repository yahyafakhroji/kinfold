// The /data routes, behind the same token and Host rules as
// every other route (server.ts checks both before it gets here). The
// dashboard and `kinfold size|retention|scan|findings|purge` call them; the
// daemon stays the only writer. Answers carry ids, counts, rule names,
// sizes and project keys; never stored text. Logs drop project keys too.

import { dirname, join } from 'node:path'
import type { Parsed } from '../../resources/context/types'
import { type PurgeReport, describePurge, purge } from '../../resources/data-control/purge'
import { type PurgeRequest, parseFindingsQuery, parsePurgeBody, parseResolveBody, parseRetentionRequest } from '../../resources/data-control/requests'
import { type ResolveAction, type ResolveOutcome, resolveFinding } from '../../resources/data-control/resolve'
import { type RetentionOutcome, type RetentionPreview, applyRetention, describePreview, describeRetention, previewRetention } from '../../resources/data-control/retention'
import { type ScanResult, describeScan, scanUntil } from '../../resources/data-control/scanner'
import type { SizeReport } from '../../resources/data-control/size'
import { SizeStillComputingError, createSizeCache } from './size-cache'
import { type UserMemoryHandlers, userMemoryRoute } from './user-memory-routes'
import type { Database } from '../../resources/sqlite/types'
import { SPOOL_DIR } from '../../resources/store/data-dir'
import { type DataSettings, type DataSettingsChange, readDataSettings, writeDataSettings } from '../../resources/store/data-settings-store'
import { type PauseHandlers, parsePauseChange, pauseHandlers } from './pause-route'
import { type DisplayChange, type DisplaySettings, readDisplaySettings, writeDisplaySettings } from '../../resources/store/display-settings'
import { type Finding, type FindingQuery, countFindings, getFinding, listFindings, pendingByRule } from '../../resources/store/findings-store'
import type { MarkerKey } from '../../resources/redaction/redact'
import { type Exclusive, runNow } from '../../resources/vectors/vector-worker'
import { type StoreReader, inlineStoreReader } from '../../resources/workers/store-reader'

/** An on-demand scan works this long, then answers with what is left; the tick carries on. */
export const SCAN_REQUEST_BUDGET_MS = 2_000

export interface FindingsView {
  findings: Finding[]
  pendingByRule: Record<string, number>
  /** Findings the query matches; the list stops at its limit. */
  total: number
}

export interface DataHandlers extends PauseHandlers {
  /** Read through the reports reader and kept (size-cache.ts): on a large store dbstat takes seconds. */
  size: () => Promise<SizeReport & { measuredAt: number }>
  /** Starts the first size read in the background, so the first ask finds a report. */
  warmSize?: () => void
  /** Rows went (a scheduled retention run): the kept size report is measured again on the next ask. */
  sizeChanged?: () => void
  retention: () => DataSettings
  /** Saves, then applies the new retention at once, so the answer shows what it removed. */
  putRetention: (change: DataSettingsChange) => { saved: DataSettings; applied: RetentionOutcome }
  /** Counts what putRetention would expire at once; saves nothing (PUT with preview: true). */
  previewRetention: (change: DataSettingsChange) => RetentionPreview
  scan: () => Promise<ScanResult>
  findings: (query: FindingQuery) => FindingsView
  /** One finding by id, whatever its state; null when there is none. */
  finding?: (id: number) => Finding | null
  resolve: (id: number, action: ResolveAction) => ResolveOutcome
  purge: (request: PurgeRequest) => PurgeReport
  /** GET /data/display: whether agents show what was recalled, and the opt-in impact test. */
  display: () => DisplayView
  putDisplay: (change: DisplayChange) => DisplayView
  /** /data/memories: what the user adds and corrects. */
  memories?: UserMemoryHandlers
}

/** The two switches, plus which agents the impact test can hold a prompt out for, so a page can say "on for Claude Code". */
export interface DisplayView extends DisplaySettings {
  holdoutHosts: readonly string[]
}

export interface DataDeps {
  db: Database
  dbPath: string
  markerKey: () => MarkerKey
  now: () => number
  log: (line: string) => void
  /** The agents the impact test covers. */
  holdoutHosts?: readonly string[]
  /** Where the size report is read; default db, on this thread. The daemon passes its reports reader. */
  reports?: StoreReader
  /** Called after the display switches are saved; the daemon rewrites display.json for the hooks. */
  onDisplay?: (settings: DisplaySettings) => void
  /** Called after rows were removed (a purge, a redacted finding's purge, a retention run): the daemon drops the dashboard's kept reports. */
  onRemoved?: () => void
}

/** PUT /data/display takes {"showRecall": boolean} and/or {"holdout": boolean}, and nothing else. */
export function parseDisplayChange(body: unknown): Parsed<DisplayChange> {
  const usage = 'body must be {"showRecall": boolean} and/or {"holdout": boolean}'
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { ok: false, error: usage }
  const keys = Object.keys(body)
  if (keys.length === 0 || keys.some((key) => key !== 'showRecall' && key !== 'holdout')) return { ok: false, error: usage }
  const { showRecall, holdout } = body as { showRecall?: unknown; holdout?: unknown }
  if ((showRecall !== undefined && typeof showRecall !== 'boolean') || (holdout !== undefined && typeof holdout !== 'boolean')) return { ok: false, error: usage }
  return { ok: true, value: { ...(showRecall !== undefined ? { showRecall } : {}), ...(holdout !== undefined ? { holdout } : {}) } }
}

export function dataHandlers(deps: DataDeps): DataHandlers {
  const { db, log } = deps
  // The spool sits beside the store in the data folder.
  const spoolDir = join(dirname(deps.dbPath), SPOOL_DIR)
  const displayView = (settings: DisplaySettings): DisplayView => ({ ...settings, holdoutHosts: deps.holdoutHosts ?? [] })
  const sizes = createSizeCache(() => (deps.reports ?? inlineStoreReader(db, deps.dbPath)).run('dataSize', {}), { now: deps.now })
  /** Rows are gone: the size report and whatever the daemon keeps of the store's counts are out of date. */
  const removed = (): void => {
    sizes.stale()
    deps.onRemoved?.()
  }
  return {
    ...pauseHandlers(dirname(deps.dbPath), deps.now, log),
    display: () => displayView(readDisplaySettings(db)),
    putDisplay: (change) => {
      const saved = writeDisplaySettings(db, change, deps.now())
      deps.onDisplay?.(saved)
      log(`display settings saved show_recall=${saved.showRecall} holdout=${saved.holdout}`)
      return displayView(saved)
    },
    size: async () => {
      const measured = await sizes.get()
      return { ...measured.report, measuredAt: measured.measuredAt }
    },
    warmSize: () => sizes.refresh(),
    sizeChanged: removed,
    retention: () => readDataSettings(db),
    putRetention: (change) => {
      const saved = writeDataSettings(db, change, deps.now())
      const applied = applyRetention(db, deps.now(), { spoolDir })
      removed()
      log(`data retention saved events=${saved.retention.events} prompts=${saved.retention.prompts} observations=${saved.retention.observations} summaries=${saved.retention.summaries} warn_bytes=${saved.warnBytes}`)
      const line = describeRetention(applied)
      if (line !== null) log(line)
      return { saved, applied }
    },
    previewRetention: (change) => {
      const preview = previewRetention(db, change, deps.now())
      log(describePreview(preview))
      return preview
    },
    scan: async () => {
      const result = await scanUntil(db, { ...deps.markerKey(), now: deps.now }, SCAN_REQUEST_BUDGET_MS)
      log(describeScan(result))
      return result
    },
    findings: (query) => ({ findings: listFindings(db, query), pendingByRule: pendingByRule(db), total: countFindings(db, query) }),
    finding: (id) => getFinding(db, id),
    resolve: (id, action) => {
      const outcome = resolveFinding(db, id, action, { ...deps.markerKey(), now: deps.now, spoolDir })
      if (outcome.ok && outcome.purge !== null) removed()
      log(`data finding resolve id=${id} action=${action} ${outcome.ok ? 'ok' : `refused=${outcome.status}`}`)
      return outcome
    },
    purge: (request) => {
      const report = purge(db, request.target, { dryRun: request.dryRun, now: deps.now, spoolDir })
      if (!request.dryRun) removed()
      log(describePurge(request.target, report))
      return report
    },
  }
}

export interface RouteAnswer {
  status: number
  body: unknown
}

type ReadBody = () => Promise<Parsed<unknown>>

const METHOD_NOT_ALLOWED: RouteAnswer = { status: 405, body: { error: 'method not allowed' } }
const RESOLVE_PATH = /^\/data\/findings\/(\d{1,15})\/resolve$/
const FINDING_PATH = /^\/data\/findings\/(\d{1,15})$/

async function withBody<T>(readBody: ReadBody, parse: (body: unknown) => Parsed<T>, answer: (value: T) => RouteAnswer | Promise<RouteAnswer>): Promise<RouteAnswer> {
  const body = await readBody()
  const parsed = body.ok ? parse(body.value) : body
  return parsed.ok ? answer(parsed.value) : { status: 400, body: { error: parsed.error } }
}

function resolveAnswer(outcome: ResolveOutcome): RouteAnswer {
  if (!outcome.ok) return { status: outcome.status, body: { error: outcome.error } }
  return { status: 200, body: { resolved: outcome.finding, purge: outcome.purge } }
}

async function retentionRoute(method: string, readBody: ReadBody, handlers: DataHandlers, exclusive: Exclusive): Promise<RouteAnswer> {
  if (method === 'GET') return { status: 200, body: handlers.retention() }
  if (method !== 'PUT') return METHOD_NOT_ALLOWED
  return withBody(readBody, parseRetentionRequest, async ({ change, preview }) => ({
    status: 200,
    body: preview ? { preview: handlers.previewRetention(change) } : await exclusive(() => handlers.putRetention(change)),
  }))
}

/** A report still being worked out is a 503 that says so: the HTTP server drops a request that waits past its idle timeout. */
async function sizeRoute(handlers: DataHandlers): Promise<RouteAnswer> {
  try {
    return { status: 200, body: await handlers.size() }
  } catch (error: unknown) {
    if (error instanceof SizeStillComputingError) return { status: 503, body: { error: error.message } }
    throw error
  }
}

/**
 * Null when the path is not a /data route, so the caller answers 404.
 * Retention, purge and resolve end with a TRUNCATE checkpoint, so they run
 * through `exclusive`: never beside the vector worker's open read snapshot.
 */
export async function dataRoute(method: string, url: URL, readBody: ReadBody, handlers: DataHandlers, exclusive: Exclusive = runNow): Promise<RouteAnswer | null> {
  const path = url.pathname
  if (path === '/data/size') return method === 'GET' ? sizeRoute(handlers) : METHOD_NOT_ALLOWED
  if (path === '/data/retention') return retentionRoute(method, readBody, handlers, exclusive)
  if (path === '/data/display') {
    if (method === 'GET') return { status: 200, body: handlers.display() }
    if (method !== 'PUT') return METHOD_NOT_ALLOWED
    return withBody(readBody, parseDisplayChange, (change) => ({ status: 200, body: handlers.putDisplay(change) }))
  }
  if (path === '/data/pause') {
    if (method === 'GET') return { status: 200, body: handlers.pause() }
    if (method !== 'PUT') return METHOD_NOT_ALLOWED
    return withBody(readBody, parsePauseChange, (change) => ({ status: 200, body: handlers.putPause(change) }))
  }
  if (path === '/data/scan') return method === 'POST' ? { status: 200, body: await handlers.scan() } : METHOD_NOT_ALLOWED
  if (path === '/data/findings') {
    if (method !== 'GET') return METHOD_NOT_ALLOWED
    const query = parseFindingsQuery(url.searchParams)
    return query.ok ? { status: 200, body: handlers.findings(query.value) } : { status: 400, body: { error: query.error } }
  }
  if (path === '/data/purge') {
    if (method !== 'POST') return METHOD_NOT_ALLOWED
    return withBody(readBody, parsePurgeBody, async (request) => ({ status: 200, body: await exclusive(() => handlers.purge(request)) }))
  }
  if (handlers.memories !== undefined) {
    const answer = await userMemoryRoute(method, path, readBody, handlers.memories, exclusive)
    if (answer !== null) return answer
  }
  const one = FINDING_PATH.exec(path)
  if (one !== null && handlers.finding !== undefined) {
    if (method !== 'GET') return METHOD_NOT_ALLOWED
    const finding = handlers.finding(Number(one[1]))
    return finding === null ? { status: 404, body: { error: 'no such finding' } } : { status: 200, body: { finding } }
  }
  const resolve = RESOLVE_PATH.exec(path)
  if (resolve === null) return null
  if (method !== 'POST') return METHOD_NOT_ALLOWED
  return withBody(readBody, parseResolveBody, async (action) => resolveAnswer(await exclusive(() => handlers.resolve(Number(resolve[1]), action))))
}

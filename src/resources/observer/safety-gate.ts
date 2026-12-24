// The daemon's safety gate for CLI login observers (codex-cli, opencode-cli).
// Before a batch goes to one of them, the gate probes the CLI and looks up
// (provider, version, binary path) in observer_safety. No row: it runs the
// planted-instruction test once and records the result. A failed row stops
// the observer: the batch is blocked, with no test and no model call, until
// the version or binary changes or the row is cleared. A probe failure is
// not remembered in the database, so a missing CLI is never stored as a
// safety failure; the gate keeps the last probe failure per provider in memory
// (probeFailures) so GET /observer/settings can show why nothing runs. A test
// cut short is no verdict either and is not stored. After a timeout it runs
// again when a wait that doubles up to ten minutes ends; after a usage limit
// the caller records the provider's own wait (process.ts), as for any batch.
// Log lines carry provider, version, status and error class only: never the
// binary path, prompt text, model output or env values.

import type { Database } from '../sqlite/types'
import { type SafetyKey, getSafety, latestSafety, markSafetyInUse, recordSafety } from '../store/observer-safety-store'
import { resetSafetyFailedEvents } from '../store/observer-reset'
import { backoffDelayMs } from './backoff'
import { runPlantedCheck } from './planted-check'
import type { CliObserverRunner } from './runners/cli-core'
import { type CliLoginProvider, type CliProbe, type ObserverErrorClass, type ObserverSettings, isCliLoginProvider, toObserverError } from './types'

/** `cli` is the build that passed; absent for a provider with nothing to check. */
export type GateResult = { ok: true; cli?: CliProbe } | { ok: false; errorClass: 'safety_check_failed' | 'tool_attempt' | ObserverErrorClass }

/** A provider whose last CLI probe failed, or whose safety test was cut short, as the dashboard sees it: no path, no detail. */
export interface ProbeFailure {
  provider: CliLoginProvider
  errorClass: ObserverErrorClass
}

export interface SafetyGate {
  check(settings: ObserverSettings): Promise<GateResult>
  reportToolAttempt(settings: ObserverSettings): Promise<void>
  /** The last probe failure per provider, until a probe succeeds; else its unfinished safety test, until one gives a verdict. */
  probeFailures(): ProbeFailure[]
  /** Ends the wait of the provider's unfinished safety test, so the next batch tests it. */
  retryCheck(provider: CliLoginProvider): void
}

export interface SafetyGateDeps {
  db: Database
  cliRunnerFor: (settings: ObserverSettings) => CliObserverRunner
  plantedCheck?: typeof runPlantedCheck
  now?: () => number
  log?: (line: string) => void
}

const passed = (key: SafetyKey): GateResult => ({ ok: true, cli: { version: key.cliVersion, binaryPath: key.binaryPath } })

/** Failures that cut a safety test short and say nothing about the CLI. */
const UNFINISHED: ReadonlySet<string> = new Set(['timeout', 'rate_limited'])
export const CHECK_RETRY_MAX_MS = 600_000

interface UnfinishedCheck {
  /** The CLI it was for (keyString). */
  id: string
  errorClass: ObserverErrorClass
  times: number
  /** No test for this CLI starts before this time. */
  retryAt: number
}

type Probed = { ok: true; key: SafetyKey; runner: CliObserverRunner } | { ok: false; errorClass: ObserverErrorClass }

function keyString(key: SafetyKey): string {
  return JSON.stringify([key.provider, key.cliVersion, key.binaryPath])
}

export function createSafetyGate(deps: SafetyGateDeps): SafetyGate {
  const plantedCheck = deps.plantedCheck ?? runPlantedCheck
  const now = deps.now ?? Date.now
  const log = deps.log ?? (() => {})
  /** Single flight: one planted check per key at a time; the entry is removed once it settles. */
  const inFlight = new Map<string, Promise<GateResult>>()
  /** The last probe failure class per provider, so a missing CLI is logged once and not every tick. */
  const probeFailures = new Map<CliLoginProvider, ObserverErrorClass>()

  /** The provider's safety test that was cut short, until any version of it has a verdict. In memory only: a restart tests again. */
  const unfinished = new Map<CliLoginProvider, UnfinishedCheck>()

  const line = (key: SafetyKey, rest: string): void => log(`observer safety provider=${key.provider} version=${key.cliVersion} ${rest}`)

  const probe = async (settings: ObserverSettings, provider: CliLoginProvider): Promise<Probed> => {
    try {
      const runner = deps.cliRunnerFor(settings)
      const found = await runner.probe()
      probeFailures.delete(provider)
      return { ok: true, runner, key: { provider, cliVersion: found.version, binaryPath: found.binaryPath } }
    } catch (error: unknown) {
      const errorClass = toObserverError(error).errorClass
      if (probeFailures.get(provider) !== errorClass) log(`observer safety provider=${provider} status=probe_failed error=${errorClass}`)
      probeFailures.set(provider, errorClass)
      return { ok: false, errorClass }
    }
  }

  const runCheck = async (key: SafetyKey, runner: CliObserverRunner): Promise<GateResult> => {
    try {
      const result = await plantedCheck(runner)
      if (!result.ok && UNFINISHED.has(result.errorClass)) {
        const id = keyString(key)
        const before = unfinished.get(key.provider)
        const times = (before?.id === id ? before.times : 0) + 1
        if (result.errorClass === 'rate_limited') unfinished.delete(key.provider)
        else unfinished.set(key.provider, { id, errorClass: result.errorClass, times, retryAt: now() + Math.min(backoffDelayMs(times), CHECK_RETRY_MAX_MS) })
        line(key, `status=unfinished error=${result.errorClass}`)
        return { ok: false, errorClass: result.errorClass }
      }
      unfinished.delete(key.provider)
      if (!result.ok) {
        recordSafety(deps.db, key, 'failed', result.errorClass, now())
        line(key, `status=failed error=${result.errorClass}`)
        return { ok: false, errorClass: result.errorClass }
      }
      recordSafety(deps.db, key, 'passed', null, now())
      const reset = resetSafetyFailedEvents(deps.db, key.provider)
      line(key, `status=passed reset=${reset}`)
      return passed(key)
    } catch (error: unknown) {
      // A store error: nothing is known about the CLI, so nothing is recorded.
      const errorClass = toObserverError(error).errorClass
      line(key, `status=check_error error=${errorClass}`)
      return { ok: false, errorClass }
    }
  }

  const check = async (settings: ObserverSettings): Promise<GateResult> => {
    if (!isCliLoginProvider(settings.provider)) return { ok: true }
    const probed = await probe(settings, settings.provider)
    if (!probed.ok) return { ok: false, errorClass: probed.errorClass }
    const row = getSafety(deps.db, probed.key)
    if (row !== null) unfinished.delete(probed.key.provider)
    if (row?.status === 'passed') {
      // Status and the dashboard read the newest row as the one in use.
      if (latestSafety(deps.db, probed.key.provider)?.status === 'failed') markSafetyInUse(deps.db, probed.key, now())
      return passed(probed.key)
    }
    if (row?.status === 'failed') return { ok: false, errorClass: (row.errorClass ?? 'safety_check_failed') as ObserverErrorClass }
    const id = keyString(probed.key)
    const running = inFlight.get(id)
    if (running !== undefined) return running
    const waiting = unfinished.get(probed.key.provider)
    if (waiting?.id === id && now() < waiting.retryAt) return { ok: false, errorClass: waiting.errorClass }
    const started = runCheck(probed.key, probed.runner)
    inFlight.set(id, started)
    const cleanup = (): void => {
      if (inFlight.get(id) === started) inFlight.delete(id)
    }
    started.then(cleanup, cleanup)
    return started
  }

  const reportToolAttempt = async (settings: ObserverSettings): Promise<void> => {
    if (!isCliLoginProvider(settings.provider)) return
    const probed = await probe(settings, settings.provider)
    if (!probed.ok) return
    try {
      recordSafety(deps.db, probed.key, 'failed', 'tool_attempt', now())
      unfinished.delete(probed.key.provider)
      line(probed.key, 'status=failed error=tool_attempt source=run')
    } catch (error: unknown) {
      line(probed.key, `status=record_error error=${toObserverError(error).errorClass}`)
    }
  }

  const listProbeFailures = (): ProbeFailure[] => {
    const byProvider = new Map<CliLoginProvider, ObserverErrorClass>([...unfinished].map(([provider, { errorClass }]) => [provider, errorClass]))
    for (const [provider, errorClass] of probeFailures) byProvider.set(provider, errorClass)
    return [...byProvider].map(([provider, errorClass]) => ({ provider, errorClass }))
  }

  return { check, reportToolAttempt, probeFailures: listProbeFailures, retryCheck: (provider) => void unfinished.delete(provider) }
}

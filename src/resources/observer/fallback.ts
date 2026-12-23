// When an agent's summaries are written by its fallback model, and the one
// sentence status and the dashboard say about it. It reads the same provider
// waits the batch routing in process.ts does, and what the safety gate
// (safety-gate.ts) has stopped.

import type { Database } from '../sqlite/types'
import { latestSafety } from '../store/observer-safety-store'
import { backsOff, providerBackoff, when } from './backoff'
import { observerLabel } from './free-models'
import type { ProbeFailure } from './safety-gate'
import { fallbackSettings } from './settings'
import { type ObserverErrorClass, type ObserverProvider, type ObserverSettings, isCliLoginProvider } from './types'

/** The one failure of a main model that sends a batch to its fallback. */
export const FALLBACK_CLASS: ObserverErrorClass = 'rate_limited'

export interface FallbackInUse {
  host: string
  /** The main provider that is out of usage. */
  main: string
  /** The fallback's label. */
  fallback: string
  /** Kinfold's next try of the main provider. */
  retryAt: number
  line: string
}

/** The gate blocks such a batch with no run row, so no backoff shows it. */
function stopped(db: Database, provider: ObserverProvider, probe: readonly ProbeFailure[]): boolean {
  if (!isCliLoginProvider(provider)) return false
  return probe.some((failure) => failure.provider === provider) || latestSafety(db, provider)?.status === 'failed'
}

/**
 * Why the fallback's last run for this agent since `since` gave no summary,
 * when it is a failure that starts no wait of its own; null when it wrote one
 * or has not run.
 */
function lastReplyProblem(db: Database, host: string, main: string, fallback: ObserverProvider, since: number): string | null {
  const last = db.query<{ status: string; errorClass: string }, Record<string, string | number>>(
    `SELECT status, coalesce(substr(error, 1, instr(error, ':') - 1), '') AS errorClass FROM observer_runs
     WHERE started_at >= $since AND host = $host AND provider = $fallback AND fallback_for = $main AND status IN ('succeeded', 'failed')
     ORDER BY id DESC LIMIT 1`,
  ).get({ host, main, fallback, since })
  if (last === null || last.status !== 'failed' || last.errorClass === 'interrupted' || backsOff(last.errorClass)) return null
  return last.errorClass
}

/** Null unless the main model is out of usage and the fallback can write: no wait of its own, not stopped by the safety gate. */
export function fallbackInUse(db: Database, host: string, settings: ObserverSettings, now: number, probe: readonly ProbeFailure[] = []): FallbackInUse | null {
  const stand = fallbackSettings(settings)
  if (!settings.enabled || stand === null || stopped(db, stand.provider, probe)) return null
  const wait = providerBackoff(db, settings.provider)
  if (wait === null || wait.errorClass !== FALLBACK_CLASS || providerBackoff(db, stand.provider) !== null) return null
  const label = observerLabel(stand)
  const next = wait.retryAt > now ? `at ${when(wait.retryAt)}` : 'with the next batch'
  const head = `${wait.provider} is out of usage (${FALLBACK_CLASS}); Kinfold tries it again ${next}`
  const problem = lastReplyProblem(db, host, wait.provider, stand.provider, wait.since)
  return {
    host, main: wait.provider, fallback: label, retryAt: wait.retryAt,
    line: problem === null
      ? `${head}. Until it answers, summaries go to ${label}`
      : `${head}. ${label} stands in, but its last reply could not be used (${problem}); what it cannot summarize waits for ${wait.provider}`,
  }
}

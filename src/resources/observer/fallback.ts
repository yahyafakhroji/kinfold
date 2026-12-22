// When an agent's summaries are written by its fallback model, and the one
// sentence status and the dashboard say about it. It reads the same provider
// waits the batch routing in process.ts does, and what the safety gate
// (safety-gate.ts) has stopped.

import type { Database } from '../sqlite/types'
import { latestSafety } from '../store/observer-safety-store'
import { providerBackoff, when } from './backoff'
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

/** Null unless the main model is out of usage and the fallback can write: no wait of its own, not stopped by the safety gate. */
export function fallbackInUse(db: Database, host: string, settings: ObserverSettings, now: number, probe: readonly ProbeFailure[] = []): FallbackInUse | null {
  const stand = fallbackSettings(settings)
  if (!settings.enabled || stand === null || stopped(db, stand.provider, probe)) return null
  const wait = providerBackoff(db, settings.provider)
  if (wait === null || wait.errorClass !== FALLBACK_CLASS || providerBackoff(db, stand.provider) !== null) return null
  const label = observerLabel(stand)
  const next = wait.retryAt > now ? `at ${when(wait.retryAt)}` : 'with the next batch'
  return {
    host, main: wait.provider, fallback: label, retryAt: wait.retryAt,
    line: `${wait.provider} is out of usage (${FALLBACK_CLASS}); Kinfold tries it again ${next}. Until it answers, summaries go to ${label}`,
  }
}

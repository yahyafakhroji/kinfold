// When an agent's summaries are written by its fallback model, and the one
// sentence status and the dashboard say about it. It reads the same provider
// waits the batch routing in process.ts does.

import type { Database } from '../sqlite/types'
import { providerBackoff, when } from './backoff'
import { observerLabel } from './free-models'
import { fallbackSettings } from './settings'
import type { ObserverErrorClass, ObserverSettings } from './types'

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

/** Null unless the main model is out of usage and the fallback has no wait of its own. */
export function fallbackInUse(db: Database, host: string, settings: ObserverSettings, now: number): FallbackInUse | null {
  const stand = fallbackSettings(settings)
  if (!settings.enabled || stand === null) return null
  const wait = providerBackoff(db, settings.provider)
  if (wait === null || wait.errorClass !== FALLBACK_CLASS || providerBackoff(db, stand.provider) !== null) return null
  const label = observerLabel(stand)
  const next = wait.retryAt > now ? `at ${when(wait.retryAt)}` : 'with the next batch'
  return {
    host, main: wait.provider, fallback: label, retryAt: wait.retryAt,
    line: `${wait.provider} is out of usage (${FALLBACK_CLASS}); Kinfold tries it again ${next}. Until it answers, summaries go to ${label}`,
  }
}

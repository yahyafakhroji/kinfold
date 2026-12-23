// Rows of observer_settings, one per host ('*' is the user default). The
// daemon is the only writer: the installer and the dashboard change a row
// through PUT /observer/settings, and the observer reads it on its next batch.
// A credential_ref names a keychain entry; no secret is ever stored here.

import type { ObserverFallback, ObserverProvider, ObserverSchedule } from '../observer/types'
import type { Database } from '../sqlite/types'

export interface ObserverSettingsInput {
  host: string
  provider: ObserverProvider
  model: string
  credentialRef: string | null
  enabled: boolean
  /** Absent keeps the stored schedule; a new row gets 'default'. */
  schedule?: ObserverSchedule
  /** The base URL of an endpoint provider; absent for every other provider. */
  endpoint?: string
  /** Absent keeps the stored fallback; null removes it. */
  fallback?: ObserverFallback | null
}

export interface ObserverSettingsRow {
  host: string
  provider: string
  model: string
  credentialRef: string | null
  enabled: boolean
  schedule: ObserverSchedule
  updatedAt: number
  endpoint?: string
  /** Left out when the agent has none. */
  fallback?: ObserverFallback
}

interface RawRow {
  host: string
  provider: string
  model: string
  credentialRef: string | null
  enabled: number
  schedule: ObserverSchedule
  updatedAt: number
  endpoint: string | null
  fallbackProvider: string | null
  fallbackModel: string | null
  fallbackCredentialRef: string | null
  fallbackEndpoint: string | null
}

const BASE_COLUMNS = 'host, provider, model, credential_ref AS credentialRef, enabled, updated_at AS updatedAt, endpoint'
const SCHEDULE_COLUMN = 'schedule'
const FALLBACK_COLUMNS = 'fallback_provider AS fallbackProvider, fallback_model AS fallbackModel, fallback_credential_ref AS fallbackCredentialRef, fallback_endpoint AS fallbackEndpoint'
const COLUMNS = `${BASE_COLUMNS}, ${SCHEDULE_COLUMN}, ${FALLBACK_COLUMNS}`
const NO_SCHEDULE_COLUMN = "'default' AS schedule"
const NO_FALLBACK_COLUMNS = 'NULL AS fallbackProvider, NULL AS fallbackModel, NULL AS fallbackCredentialRef, NULL AS fallbackEndpoint'

/** The stored fallback as written; resolveObserverSettings is what checks a hand-edited one. */
function fallbackOf(raw: RawRow): ObserverFallback | null {
  if (raw.fallbackProvider === null) return null
  const fallback = { provider: raw.fallbackProvider as ObserverProvider, model: raw.fallbackModel ?? '', credentialRef: raw.fallbackCredentialRef }
  return raw.fallbackEndpoint === null ? fallback : { ...fallback, endpoint: raw.fallbackEndpoint }
}

/** The endpoint and the fallback are left out when empty, so a row without them looks as it did before v14 and v22. */
function fromRaw(raw: RawRow): ObserverSettingsRow {
  const { host, provider, model, credentialRef, schedule, updatedAt, endpoint } = raw
  const fallback = fallbackOf(raw)
  return {
    host, provider, model, credentialRef, enabled: raw.enabled !== 0, schedule, updatedAt,
    ...(endpoint === null ? {} : { endpoint }),
    ...(fallback === null ? {} : { fallback }),
  }
}

export function listObserverSettings(db: Database): ObserverSettingsRow[] {
  // Install and the settings page may read a store still at schema 20 or 21, before the daemon migrates it.
  const present = new Set(db.query<{ name: string }, []>('PRAGMA table_info(observer_settings)').all().map((column) => column.name))
  const columns = [
    BASE_COLUMNS,
    present.has('schedule') ? SCHEDULE_COLUMN : NO_SCHEDULE_COLUMN,
    present.has('fallback_provider') ? FALLBACK_COLUMNS : NO_FALLBACK_COLUMNS,
  ].join(', ')
  return db.query<RawRow, []>(`SELECT ${columns} FROM observer_settings ORDER BY host`).all().map(fromRaw)
}

/** Insert or replace the host's row; returns it as stored. */
export function upsertObserverSettings(db: Database, input: ObserverSettingsInput, now: number): ObserverSettingsRow {
  const { fallback } = input
  const row = db.query<RawRow, Record<string, string | number | null>>(
    `INSERT INTO observer_settings (host, provider, model, credential_ref, enabled, schedule, updated_at, endpoint,
       fallback_provider, fallback_model, fallback_credential_ref, fallback_endpoint)
     VALUES ($host, $provider, $model, $credentialRef, $enabled, coalesce($schedule, 'default'), $now, $endpoint,
       $fallbackProvider, $fallbackModel, $fallbackCredentialRef, $fallbackEndpoint)
     ON CONFLICT (host) DO UPDATE SET provider = excluded.provider, model = excluded.model,
       credential_ref = excluded.credential_ref, enabled = excluded.enabled,
       schedule = coalesce($schedule, observer_settings.schedule), updated_at = excluded.updated_at,
       endpoint = excluded.endpoint,
       fallback_provider = iif($keepFallback, observer_settings.fallback_provider, excluded.fallback_provider),
       fallback_model = iif($keepFallback, observer_settings.fallback_model, excluded.fallback_model),
       fallback_credential_ref = iif($keepFallback, observer_settings.fallback_credential_ref, excluded.fallback_credential_ref),
       fallback_endpoint = iif($keepFallback, observer_settings.fallback_endpoint, excluded.fallback_endpoint)
     RETURNING ${COLUMNS}`,
  ).get({
    host: input.host, provider: input.provider, model: input.model, credentialRef: input.credentialRef, enabled: input.enabled ? 1 : 0,
    schedule: input.schedule ?? null, now, endpoint: input.endpoint ?? null,
    keepFallback: fallback === undefined ? 1 : 0, fallbackProvider: fallback?.provider ?? null, fallbackModel: fallback?.model ?? null,
    fallbackCredentialRef: fallback?.credentialRef ?? null, fallbackEndpoint: fallback?.endpoint ?? null,
  })
  if (row === null) throw new Error('observer settings upsert returned no row')
  return fromRaw(row)
}

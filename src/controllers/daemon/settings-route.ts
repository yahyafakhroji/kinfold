// GET and PUT /observer/settings (the daemon is the single writer).
// The installer saves each host's observer choice here, and the dashboard will
// reuse the same routes. PUT checks everything resolveObserverSettings would
// later refuse, so a stored row never fails a batch as config_invalid. Errors
// name the field, never echo its value.

import type { Parsed } from '../../resources/context/types'
import { backoffLine, clearBackoff, providerBackoffs } from '../../resources/observer/backoff'
import { type FallbackInUse, fallbackInUse } from '../../resources/observer/fallback'
import type { ProbeFailure, SafetyGate } from '../../resources/observer/safety-gate'
import { KNOWN_HOSTS, isRecord } from '../../system/contract/event'
import { checkEndpoint } from '../../resources/observer/endpoint'
import { parseGooseModel } from '../../resources/observer/runners/goose-cli'
import { CLAUDE_TOKEN_REF, SAME_SERVICE_FALLBACK, credentialRefProblem, isEndpointProvider, providerTakesKey, resolveObserverSettings, sameService } from '../../resources/observer/settings'
import { CLI_LOGIN_PROVIDERS, type CliLoginProvider, OBSERVER_PROVIDERS, OBSERVER_SCHEDULES, type ObserverFallback, type ObserverProvider, type ObserverSchedule, type ObserverSettings, toObserverError, isCliLoginProvider } from '../../resources/observer/types'
import { assertCredentialRef, assertStorableValue, isSystemCredentialRef } from '../../resources/secrets/credentials'
import type { KeyStore } from '../../resources/secrets/key-store'
import { type SafetyRow, clearFailedSafety, listSafety } from '../../resources/store/observer-safety-store'
import type { Database } from '../../resources/sqlite/types'
import { type ObserverSettingsInput, type ObserverSettingsRow, listObserverSettings, upsertObserverSettings } from '../../resources/store/observer-settings-store'

const HOST_PATTERN = /^(\*|[a-z0-9][a-z0-9._-]{0,63})$/
export const MAX_MODEL_CHARS = 200
/**
 * Hosts whose effective setting GET always reports, row or not. Every host the
 * contract knows is listed, so Codex and Cursor can be set before they are installed.
 */
export const REPORTED_HOSTS = KNOWN_HOSTS

export type EffectiveSettings = { host: string } & ({ settings: ObserverSettings } | { error: string })

/** A safety row as the page sees it: the resolved binary path stays in the daemon. */
export type SafetyView = Omit<SafetyRow, 'binaryPath'>

export interface ObserverSettingsView {
  rows: ObserverSettingsRow[]
  safety: SafetyView[]
  /** The safety gate's last probe failure per CLI provider; kept in memory only, never a row. */
  probe: ProbeFailure[]
  /** Providers that keep failing and wait between tries (observer/backoff.ts). */
  backoff: BackoffView[]
  /** Agents whose summaries are going to their fallback model (observer/fallback.ts). */
  fallbacks: FallbackInUse[]
  effective: EffectiveSettings[]
  /** What the claude-cli observer signs in with: a stored long-lived token, the CLI's own login, or unknown when the key store cannot be asked. */
  claudeAuth: ClaudeAuth
}

export type ClaudeAuth = 'token' | 'login' | 'unknown'

/** The claude-cli observer's long-lived token in the key store; the value goes in and never comes back out. */
export interface ObserverToken {
  auth(): ClaudeAuth
  set(value: string): void
  clear(): void
}

export function keyStoreToken(store: KeyStore | null): ObserverToken | null {
  if (store === null) return null
  return {
    auth: () => {
      try {
        // Metadata only: whether an entry exists, never its value.
        return store.exists(CLAUDE_TOKEN_REF) ? 'token' : 'login'
      } catch {
        return 'unknown'
      }
    },
    set: (value) => store.set(CLAUDE_TOKEN_REF, value),
    clear: () => void store.delete(CLAUDE_TOKEN_REF),
  }
}

/** A pasted token: surrounding space and line ends go; the rest must be one storable value. The value is never echoed. */
export function parseTokenPut(body: unknown): Parsed<string> {
  if (!isRecord(body) || typeof body.token !== 'string') return { ok: false, error: 'token must be a string' }
  const value = body.token.trim()
  try {
    assertStorableValue(value)
  } catch {
    return { ok: false, error: 'token must be 1 to 512 printable characters without spaces or quotes' }
  }
  return { ok: true, value }
}

export interface BackoffView {
  provider: string
  errorClass: string
  failures: number
  since: number
  retryAt: number
  /** The sentence status and the dashboard show, written once here so both say the same. */
  line: string
}

export interface ObserverSettingsHandlers {
  list: () => ObserverSettingsView
  /** Refused when the row it would leave pairs a main model and a fallback on one service. */
  put: (input: ObserverSettingsInput) => Parsed<ObserverSettingsRow>
  /** Forgets a CLI provider's failed safety rows so its next batch tests again; returns the count. */
  recheck: (provider: CliLoginProvider) => number
  /** The claude-cli token; null when this daemon has no key store to keep it in. */
  token: { auth: () => ClaudeAuth; save: (value: string) => void; remove: () => void } | null
}

/** POST /observer/recheck body. The error names the field and never echoes the value. */
export function parseRecheck(body: unknown): Parsed<CliLoginProvider> {
  const provider = isRecord(body) ? body.provider : undefined
  if (!isCliLoginProvider(provider)) return { ok: false, error: `provider must be one of ${CLI_LOGIN_PROVIDERS.join(', ')}` }
  return { ok: true, value: provider }
}

function parseCredentialRef(value: unknown): Parsed<string | null> {
  if (value === undefined || value === null) return { ok: true, value: null }
  if (typeof value !== 'string') return { ok: false, error: 'credentialRef must be a string or null' }
  try {
    assertCredentialRef(value)
  } catch {
    return { ok: false, error: 'credentialRef must be a short lowercase name' }
  }
  if (isSystemCredentialRef(value)) return { ok: false, error: 'credentialRef names a key Kinfold keeps for itself' }
  return { ok: true, value }
}

/** The provider, model, key name and endpoint of a main model or a fallback: one set of rules for both. */
function parseModelChoice(body: Record<string, unknown>): Parsed<ObserverFallback> {
  const { provider, model } = body
  if (!OBSERVER_PROVIDERS.includes(provider as ObserverProvider)) {
    return { ok: false, error: `provider must be one of ${OBSERVER_PROVIDERS.join(', ')}` }
  }
  if (typeof model !== 'string' || model.trim() === '' || model.length > MAX_MODEL_CHARS) {
    return { ok: false, error: 'model must be a non-empty string' }
  }
  const ref = parseCredentialRef(body.credentialRef)
  if (!ref.ok) return ref
  const known = provider as ObserverProvider
  if (known === 'goose-cli') {
    const goose = parseGooseModel(model.trim())
    if (!goose.ok) return goose
  }
  const endpoint = parseEndpoint(known, body.endpoint)
  if (!endpoint.ok) return endpoint
  const credentialRef = providerTakesKey(known) ? ref.value : null
  const refProblem = credentialRef === null ? null : credentialRefProblem(known, credentialRef)
  if (refProblem !== null) return { ok: false, error: `credentialRef ${refProblem}` }
  const value: ObserverFallback = { provider: known, model: model.trim(), credentialRef }
  return { ok: true, value: endpoint.value === null ? value : { ...value, endpoint: endpoint.value } }
}

/** Undefined when the body names none (the stored one stays), null when it removes it. */
function parseFallback(value: unknown): Parsed<ObserverFallback | null | undefined> {
  if (value === undefined || value === null) return { ok: true, value }
  if (!isRecord(value)) return { ok: false, error: 'fallback must be an object or null' }
  const parsed = parseModelChoice(value)
  // "the endpoint must use https" reads as "fallback endpoint must use https".
  return parsed.ok ? parsed : { ok: false, error: `fallback ${parsed.error.replace(/^the /, '')}` }
}

export function parseSettingsPut(body: unknown): Parsed<ObserverSettingsInput> {
  if (!isRecord(body)) return { ok: false, error: 'body must be a JSON object' }
  const { host, enabled, schedule } = body
  if (typeof host !== 'string' || !HOST_PATTERN.test(host)) return { ok: false, error: 'host must be "*" or a short lowercase name' }
  const main = parseModelChoice(body)
  if (!main.ok) return main
  if (enabled !== undefined && typeof enabled !== 'boolean') return { ok: false, error: 'enabled must be a boolean' }
  if (schedule !== undefined && !OBSERVER_SCHEDULES.includes(schedule as ObserverSchedule)) {
    return { ok: false, error: `schedule must be ${OBSERVER_SCHEDULES.join(' or ')}` }
  }
  const fallback = parseFallback(body.fallback)
  if (!fallback.ok) return fallback
  if (fallback.value && sameService(main.value, fallback.value)) return { ok: false, error: SAME_SERVICE_FALLBACK }
  return {
    ok: true,
    value: {
      host, ...main.value, enabled: enabled ?? true,
      ...(schedule === undefined ? {} : { schedule: schedule as ObserverSchedule }),
      ...(fallback.value === undefined ? {} : { fallback: fallback.value }),
    },
  }
}

/** The checked endpoint of an endpoint provider; null for any other, whose endpoint is dropped. */
function parseEndpoint(provider: ObserverProvider, value: unknown): Parsed<string | null> {
  if (!isEndpointProvider(provider)) return { ok: true, value: null }
  if (value === undefined || value === null || value === '') return { ok: false, error: `endpoint is needed for ${provider}` }
  if (typeof value !== 'string') return { ok: false, error: 'endpoint must be a string' }
  const checked = checkEndpoint(provider, value)
  return checked.ok ? checked : { ok: false, error: checked.error }
}

function effectiveFor(db: Database, host: string): EffectiveSettings {
  try {
    return { host, settings: resolveObserverSettings(db, host) }
  } catch (error: unknown) {
    return { host, error: toObserverError(error).errorClass }
  }
}

export function observerSettingsView(db: Database, probe: readonly ProbeFailure[] = [], now: number = Date.now(), claudeAuth: ClaudeAuth = 'login'): ObserverSettingsView {
  const rows = listObserverSettings(db)
  const hosts = [...new Set([...REPORTED_HOSTS, ...rows.map((row) => row.host).filter((host) => host !== '*')])]
  const safety = listSafety(db).map(({ binaryPath: _binaryPath, ...rest }) => rest)
  const backoff = providerBackoffs(db).map((entry) => ({
    provider: entry.provider, errorClass: entry.errorClass, failures: entry.failures, since: entry.since, retryAt: entry.retryAt, line: backoffLine(entry, now, { claudeToken: claudeAuth === 'token' }),
  }))
  const effective = hosts.map((host) => effectiveFor(db, host))
  const fallbacks = effective.flatMap((entry) => ('settings' in entry ? fallbackInUse(db, entry.host, entry.settings, now, probe) ?? [] : []))
  return { rows, safety, probe: probe.map(({ provider, errorClass }) => ({ provider, errorClass })), backoff, fallbacks, effective, claudeAuth }
}

/**
 * The default's fallback, for an agent about to get its first row: without it
 * the new row would drop the one the agent has used so far. Left out when it
 * cannot be used, or not next to this main model.
 */
function inheritedFallback(db: Database, input: ObserverSettingsInput): ObserverFallback | undefined {
  const current = effectiveFor(db, input.host)
  if (!('settings' in current) || current.settings.source !== 'default-row') return undefined
  const { fallback } = current.settings
  return fallback === undefined || sameService(input, fallback) ? undefined : fallback
}

/** One transaction: a body that names no fallback keeps the stored one, so the pair is checked against the row it replaces. */
function saveSettings(db: Database, input: ObserverSettingsInput, now: number): Parsed<ObserverSettingsRow> {
  return db.transaction((): Parsed<ObserverSettingsRow> => {
    const stored = listObserverSettings(db).find((row) => row.host === input.host)
    const inherited = input.fallback === undefined && stored === undefined ? inheritedFallback(db, input) : undefined
    const fallback = input.fallback === undefined ? stored?.fallback : input.fallback
    if (fallback && sameService(input, fallback)) return { ok: false, error: SAME_SERVICE_FALLBACK }
    return { ok: true, value: upsertObserverSettings(db, inherited === undefined ? input : { ...input, fallback: inherited }, now) }
  })()
}

/** Logs the host and providers only. `gate` is the daemon's safety gate, null while it does not observe. */
export function settingsHandlers(db: Database, now: () => number, log: (line: string) => void, gate: () => Pick<SafetyGate, 'probeFailures' | 'retryCheck'> | null = () => null, token: ObserverToken | null = null): ObserverSettingsHandlers {
  return {
    list: () => observerSettingsView(db, gate()?.probeFailures() ?? [], now(), token?.auth() ?? 'login'),
    token: token === null ? null : {
      auth: () => token.auth(),
      save: (value) => {
        token.set(value)
        // A new credential is the user's answer to a login that stopped working: the next batch tries at once.
        clearBackoff(db, 'claude-cli', now())
        log('observer claude-cli token saved')
      },
      remove: () => {
        token.clear()
        clearBackoff(db, 'claude-cli', now())
        log('observer claude-cli token removed')
      },
    },
    put: (input) => {
      const saved = saveSettings(db, input, now())
      if (!saved.ok) return saved
      const row = saved.value
      // Saving a CLI choice, main or fallback, is the user's answer to a stopped observer, even when the row is unchanged.
      for (const provider of [row.provider, row.fallback?.provider]) {
        if (!isCliLoginProvider(provider)) continue
        clearFailedSafety(db, provider)
        gate()?.retryCheck(provider)
      }
      log(`observer settings saved host=${row.host} provider=${row.provider} enabled=${row.enabled} schedule=${row.schedule} fallback=${row.fallback?.provider ?? 'none'}`)
      return saved
    },
    recheck: (provider) => {
      const cleared = clearFailedSafety(db, provider)
      gate()?.retryCheck(provider)
      log(`observer recheck provider=${provider} cleared=${cleared}`)
      return cleared
    },
  }
}

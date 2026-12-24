// The observer contract: what goes to the model, what may come back, and the
// one runner interface every provider implements. A runner only turns a
// prompt into text; parsing, evidence and storage stay in the daemon, so a
// provider swap never changes what gets stored.

import type { EvidenceStrength } from '../../system/evidence'

export const OBSERVATION_TYPES = ['discovery', 'decision', 'change', 'bugfix', 'feature', 'refactor', 'problem'] as const
export type ObservationType = (typeof OBSERVATION_TYPES)[number]

export const EVIDENCE_STRENGTHS: readonly EvidenceStrength[] = ['tool-verified', 'interpretation', 'user-stated']

/** One stored event as the observer sees it: the redacted payload, never the raw hook input. */
export interface ObserverEvent {
  eventId: string
  sessionId: number
  promptNumber: number | null
  kind: string
  toolName: string | null
  /** JSON of the event after edge and daemon redaction. */
  payload: string
  withheld: string | null
  occurredAt: number
}

export interface ObserverPrompt {
  system: string
  user: string
  /** The events rendered into `user`, in order. Only these may be cited. */
  eventIds: readonly string[]
}

/** How a new observation bears on one the session was shown as memory. */
export const RELATION_KINDS = ['confirms', 'updates', 'contradicts'] as const
export type RelationKind = (typeof RELATION_KINDS)[number]

export interface ObservationRelation {
  kind: RelationKind
  /** An id from the prior-memory block of the same run, in the same project. */
  observationId: number
}

export interface ParsedObservation {
  type: ObservationType
  title: string
  narrative: string
  facts: string[]
  files: string[]
  evidence: { strength: EvidenceStrength; sourceEventIds: string[] }
  relations: ObservationRelation[]
}

export interface ParsedSummary {
  request: string
  learned: string
  completed: string
  nextSteps: string
}

export interface ObserverOutput {
  observations: ParsedObservation[]
  summary: ParsedSummary | null
  /** Cited ids that were not in the batch, and observations dropped for having no valid citation left. */
  droppedIds: number
  droppedObservations: number
  /** Relations naming an id the run never showed (or another project's), an unknown kind, or a malformed entry. */
  droppedRelations: number
}

export interface RunnerUsage {
  inputTokens?: number
  outputTokens?: number
}

export interface RunnerResult {
  text: string
  /** The model that actually answered, when the provider reports it; else the configured one. */
  model: string
  usage?: RunnerUsage
}

/** A CLI build as its probe found it. */
export interface CliProbe { version: string; binaryPath: string }

export interface ObserverRunner {
  /** `checked` is the build the safety gate passed: a CLI login runner that finds another one runs nothing. */
  run(prompt: ObserverPrompt, checked?: CliProbe): Promise<RunnerResult>
}

export const OBSERVER_PROVIDERS = [
  'claude-cli',
  'openrouter',
  'codex-cli',
  'opencode-cli',
  'goose-cli',
  'anthropic-api',
  'openai-api',
  'gemini-api',
  'qwen-api',
  'openai-compatible',
] as const
export type ObserverProvider = (typeof OBSERVER_PROVIDERS)[number]

/**
 * Providers called over HTTP with no tools in the request, so no tool can run
 * whatever the session text says. Each reads a key from the system key store;
 * the OpenAI-compatible endpoint reads one only when its row names one.
 */
export const HTTP_API_PROVIDERS = ['openrouter', 'anthropic-api', 'openai-api', 'gemini-api', 'qwen-api', 'openai-compatible'] as const
export type HttpApiProvider = (typeof HTTP_API_PROVIDERS)[number]

/** Providers whose base URL is a setting of the row rather than fixed in the runner. */
export const ENDPOINT_PROVIDERS = ['qwen-api', 'openai-compatible'] as const
export type EndpointProvider = (typeof ENDPOINT_PROVIDERS)[number]

/**
 * CLI providers built from the docs that could not be run live, so they are
 * listed but never pickable, with the reason shown beside them.
 */
export const UNPROVEN_CLI_PROVIDERS: Readonly<Record<string, string>> = {
  'auggie-cli': 'built from the docs, not proven: a live run needs an Augment account, and the docs do not describe the --mode json events',
}

/**
 * Providers that borrow the user's own CLI login instead of a Keychain key.
 * A CLI joins this list only when its docs confirm a headless mode, a way to
 * turn every tool off, and reuse of the existing login. The agents checked
 * and left out, with the doc line for each, are in
 * runners/CLI-LOGIN-CANDIDATES.md.
 */
export const CLI_LOGIN_PROVIDERS = ['codex-cli', 'opencode-cli', 'goose-cli'] as const
export type CliLoginProvider = (typeof CLI_LOGIN_PROVIDERS)[number]

export function isCliLoginProvider(provider: unknown): provider is CliLoginProvider {
  return (CLI_LOGIN_PROVIDERS as readonly unknown[]).includes(provider)
}

/** When an enabled observer runs: while the session is live, or only once it has ended. */
export const OBSERVER_SCHEDULES = ['default', 'save'] as const
export type ObserverSchedule = (typeof OBSERVER_SCHEDULES)[number]
/** What a user picks for an agent: a schedule, or Off (enabled = 0). */
export type ObserverMode = ObserverSchedule | 'off'

export function observerMode(settings: { enabled: boolean; schedule?: ObserverSchedule }): ObserverMode {
  return settings.enabled ? (settings.schedule ?? 'default') : 'off'
}

/** The model that writes an agent's summaries while its main model is out of usage. */
export interface ObserverFallback {
  provider: ObserverProvider
  model: string
  credentialRef: string | null
  endpoint?: string
}

export interface ObserverSettings {
  provider: ObserverProvider
  model: string
  /** Keychain account name for the provider's key; null when the provider needs none. */
  credentialRef: string | null
  enabled: boolean
  /** Absent means Default. */
  schedule?: ObserverSchedule
  /** The base URL, for an endpoint provider only; checked by observer/endpoint.ts. */
  endpoint?: string
  /** Where the setting came from: a host row, the '*' row, or the built-in default. */
  source: 'host' | 'default-row' | 'built-in'
  fallback?: ObserverFallback
  /** Why a stored fallback cannot be used; the main model still runs. */
  fallbackProblem?: string
}

/** Error classes are the only failure detail that reaches logs and observer_runs. */
export const OBSERVER_ERROR_CLASSES = [
  'credential_missing',
  'credential_error',
  'cli_missing',
  'exit_nonzero',
  'timeout',
  'http_error',
  'bad_response',
  'bad_output',
  'config_invalid',
  'interrupted',
  'internal',
  'tool_attempt',
  'safety_check_failed',
  'auth_expired',
  'not_logged_in',
  'rate_limited',
] as const
export type ObserverErrorClass = (typeof OBSERVER_ERROR_CLASSES)[number]

/** The class part of a stored run error ("<class>: <detail>"); a row with no colon, an unknown class or no error is "other". */
export function errorClassOf(error: string | null): ObserverErrorClass | 'other' {
  const head = (error ?? '').split(':')[0]?.trim() ?? ''
  return OBSERVER_ERROR_CLASSES.includes(head as ObserverErrorClass) ? (head as ObserverErrorClass) : 'other'
}

/**
 * A failure we can name. `detail` is written by this codebase (an exit code, an
 * HTTP status, a validator message) and never carries prompt text or model output.
 */
export class ObserverError extends Error {
  readonly errorClass: ObserverErrorClass
  readonly detail: string

  constructor(errorClass: ObserverErrorClass, detail: string) {
    super(`${errorClass}: ${detail}`)
    this.name = 'ObserverError'
    this.errorClass = errorClass
    this.detail = detail
  }
}

export function toObserverError(error: unknown): ObserverError {
  if (error instanceof ObserverError) return error
  // Unknown errors keep only their name: a message could quote a payload.
  return new ObserverError('internal', error instanceof Error ? error.name : 'unknown error')
}

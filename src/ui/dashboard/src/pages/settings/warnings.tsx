// What GET /observer/settings answers, and the notices it leads to: a model
// that keeps failing, one the safety check stopped, and an agent whose
// summaries are going to its fallback.

import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button } from '../../components/ui/button'
import { Notice } from '../../components/ui/notice'
import { problemText } from '../../lib/activity'
import { api, errorText } from '../../lib/api'
import type { ClaudeAuth } from './claude-token'
import type { ModelChoice } from './model-fields'

export interface Choice extends ModelChoice {
  credentialRef: string | null
  enabled: boolean
  /** Absent from a daemon older than the modes. */
  schedule?: 'default' | 'save'
  source?: 'host' | 'default-row' | 'built-in'
  fallback?: ModelChoice
  /** Why a stored fallback cannot be used; `fallback` is then absent. */
  fallbackProblem?: string
}

export interface FallbackInUse {
  host: string
  /** The main provider that is out of usage. */
  main: string
  fallback: string
  retryAt: number
  line: string
}

interface SafetyRow {
  provider: string
  status: string
  errorClass: string | null
  checkedAt?: number
}

export interface SettingsView {
  rows: (Choice & { host: string })[]
  effective: ({ host: string; settings: Choice } | { host: string; error: string })[]
  safety?: SafetyRow[]
  probe?: { provider: string; errorClass: string }[]
  backoff?: { provider: string; errorClass?: string; line: string }[]
  /** Agents whose summaries go to their fallback now. Absent from a daemon that has no fallbacks. */
  fallbacks?: FallbackInUse[]
  /** Absent from a daemon older than 0.6.0. */
  claudeAuth?: ClaudeAuth
}

/** The fallback standing in for an agent. The default's card ('*') follows the agents that use the default. */
export function fallbackInUse(view: SettingsView, host: string): FallbackInUse | null {
  const hosts = host !== '*' ? [host] : view.effective.flatMap((entry) => ('settings' in entry && entry.settings.source === 'default-row' ? [entry.host] : []))
  return view.fallbacks?.find((entry) => hosts.includes(entry.host)) ?? null
}

function mainBackoff(view: SettingsView, host: string, provider: string) {
  const backoff = view.backoff?.find((row) => row.provider === provider) ?? null
  return backoff?.errorClass === 'rate_limited' && fallbackInUse(view, host)?.main === provider ? null : backoff
}

/** The failed check of the version in use: the newest row, a failed one winning a tie, as the daemon reads it (latestSafety). */
function failedSafety(view: SettingsView, provider: string): SafetyRow | null {
  const rows = (view.safety ?? []).filter((row) => row.provider === provider)
  const newest = Math.max(...rows.map((row) => row.checkedAt ?? 0))
  return rows.find((row) => row.status === 'failed' && (row.checkedAt ?? 0) === newest) ?? null
}

/** Failures that cut the safety check short; the daemon runs it again on its own. */
const UNFINISHED_CHECK: ReadonlySet<string> = new Set(['timeout', 'rate_limited'])

/** The tool could not be started, or its safety check failed: it runs nothing until that is fixed. */
export function isStopped(view: SettingsView, provider: string): boolean {
  return failedSafety(view, provider) !== null || (view.probe ?? []).some((row) => row.provider === provider)
}

export function hasWarning(view: SettingsView, host: string, provider: string): boolean {
  return isStopped(view, provider) || mainBackoff(view, host, provider) !== null
}

const WORDS = {
  main: { unprobed: 'Summaries are not running', failing: 'Summaries keep failing', stopped: 'summaries are stopped', blocked: 'Summaries are stopped' },
  fallback: { unprobed: 'The fallback cannot run', failing: 'The fallback keeps failing', stopped: 'the fallback is stopped', blocked: 'The fallback is stopped' },
} as const

export function Warnings({ view, host, provider, part }: { view: SettingsView; host: string; provider: string; part: 'main' | 'fallback' }) {
  const client = useQueryClient()
  const words = WORDS[part]
  const stopped = failedSafety(view, provider)
  const unprobed = view.probe?.find((row) => row.provider === provider) ?? null
  const backoff = part === 'main' ? mainBackoff(view, host, provider) : view.backoff?.find((row) => row.provider === provider) ?? null
  const recheck = useMutation({ mutationFn: () => api('POST', '/observer/recheck', { provider }), onSuccess: () => void client.invalidateQueries({ queryKey: ['/observer/settings'] }) })
  return (
    <>
      {unprobed === null ? null : UNFINISHED_CHECK.has(unprobed.errorClass)
        ? <Notice tone="bad">{words.unprobed}: Kinfold's check of this tool did not finish ({problemText(unprobed.errorClass)}). Kinfold tries it again on its own, within ten minutes.</Notice>
        : <Notice tone="bad">{words.unprobed}: Kinfold could not start this tool ({problemText(unprobed.errorClass)}). Install it or sign in to it; Kinfold tries again on its own.</Notice>}
      {backoff !== null ? <Notice tone="bad">{words.failing} and Kinfold is waiting before it tries again. {backoff.line}</Notice> : null}
      {stopped !== null ? (
        <Notice tone="bad">
          {stopped.errorClass === 'safety_check_failed'
            ? `This model failed Kinfold's safety check (it followed an instruction hidden in the test text), so ${words.stopped}. Choose another model or tool, then check again.`
            : `${words.blocked}: the safety check could not run (${problemText(stopped.errorClass)}). Fix that, then check again.`}
          <div className="mt-2">
            {recheck.isSuccess ? <span className="text-muted">Queued. The next batch runs the check again, within a minute.</span> : <Button size="sm" disabled={recheck.isPending} onClick={() => recheck.mutate()}>Check again</Button>}
          </div>
          {recheck.isError ? <p className="mt-1 text-bad">{errorText(recheck.error)}</p> : null}
        </Notice>
      ) : null}
    </>
  )
}

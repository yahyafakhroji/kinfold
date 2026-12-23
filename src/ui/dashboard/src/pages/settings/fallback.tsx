// What an agent does while its main model is out of usage: wait for the
// reset, or let one other model on another service write the summaries.

import { useMutation } from '@tanstack/react-query'
import { useId } from 'react'
import { Button } from '../../components/ui/button'
import { Notice } from '../../components/ui/notice'
import { api, errorText } from '../../lib/api'
import type { Mode } from './agents'
import { type AgentForm, type ModelChoice, ModelFields, type TestResult, TestAnswer, choiceBody, formOf, isComplete, isLoopbackEndpoint } from './model-fields'
import { type SettingsView, Warnings } from './warnings'

/** Null is "Wait for the reset". */
export type FallbackForm = AgentForm | null

/** The fallback as the card holds it until it is saved. */
export interface FallbackDraft {
  form: FallbackForm
  /** The person changed it here. */
  touched: boolean
  /** A change of the main service cleared it. */
  dropped: boolean
  /** The draft that change cleared. */
  before?: FallbackDraft
}

/** Mirrors install's wantsFallback (src/controllers/install/observer-fallback.ts). */
function runsHere(form: AgentForm): boolean {
  return form.provider === 'goose-cli' ? form.model.trim().startsWith('ollama/') : form.provider === 'openai-compatible' && isLoopbackEndpoint(form.endpoint)
}

/** Off runs no model. A model on this machine rarely has a usage limit, but one that proxies a hosted service can, so a fallback the agent has stays in sight. */
export function fallbackShown(form: AgentForm, mode: Mode, hasFallback = false): boolean {
  return mode !== 'off' && (hasFallback || !runsHere(form))
}

export function fallbackAfterMain(fallback: FallbackForm, mainProvider: string): { fallback: FallbackForm; dropped: boolean } {
  return fallback?.provider === mainProvider ? { fallback: null, dropped: true } : { fallback, dropped: false }
}

/**
 * The draft after the main service changed. A stored fallback that cannot be
 * used is not in the draft, yet it is dropped the same way. A dropped one
 * comes back when the main model moves on to another service.
 */
export function draftAfterMain(current: FallbackDraft, stored: ModelChoice | null, mainProvider: string): FallbackDraft {
  const draft = current.dropped && current.before !== undefined ? current.before : current
  const held = draft.form ?? (draft.touched || stored === null ? null : formOf(stored))
  return fallbackAfterMain(held, mainProvider).dropped ? { form: null, touched: draft.touched, dropped: true, before: draft } : draft
}

export interface SavedWith {
  main: AgentForm
  /** The stored fallback's provider, usable or not. */
  stored: string | null
  /** Whether the page shows the fallback's fields. */
  shown: boolean
}

export interface FallbackToSend {
  body: { fallback?: Record<string, unknown> | null }
  /** The person's change is not in the body, because it is unfinished and its fields are hidden. */
  leftOut: boolean
}

/** What a save says about the fallback. Naming none keeps the stored one, which may be newer than the page; an agent with no row of its own then keeps the default's. */
export function fallbackToSend(draft: FallbackDraft, { main, stored, shown }: SavedWith): FallbackToSend {
  const dropped = draft.dropped || (draft.touched && stored === main.provider)
  if (!dropped && !draft.touched) return { body: {}, leftOut: false }
  if (!shown && draft.form !== null && !isComplete(draft.form)) return { body: dropped ? { fallback: null } : {}, leftOut: true }
  return { body: { fallback: draft.form === null ? null : choiceBody(draft.form) }, leftOut: false }
}

const WAIT = { value: 'wait', label: 'Wait for the reset' }
const UNUSABLE = { value: 'unusable', label: 'Saved fallback (cannot be used)' }

export interface FallbackSectionProps {
  view: SettingsView
  host: string
  draft: FallbackDraft
  onChange: (draft: FallbackDraft) => void
  mainProvider: string
  /** Why the stored fallback cannot be used. */
  problem: string | undefined
  shown: boolean
  disabled: boolean
  open: boolean
}

export function FallbackSection({ view, host, draft, onChange, mainProvider, problem, shown, disabled, open }: FallbackSectionProps) {
  const base = useId()
  const { form } = draft
  const test = useMutation({ mutationFn: (model: AgentForm) => api<TestResult>('POST', '/observer/test', { host, ...choiceBody(model), enabled: true, schedule: 'default' }) })
  const change = (next: FallbackForm) => {
    test.reset()
    onChange({ form: next, touched: true, dropped: false })
  }
  const isUnusable = problem !== undefined && !draft.touched && !draft.dropped
  const lead = {
    options: isUnusable ? [UNUSABLE, WAIT] : [WAIT],
    value: isUnusable ? UNUSABLE.value : WAIT.value,
    onPick: (value: string) => { if (value === WAIT.value) change(null) },
  }
  const cleared = draft.dropped ? <Notice>The fallback was cleared: it used the same service as the main model.</Notice> : null
  if (!shown) return cleared
  return (
    <div role="group" aria-labelledby={`${base}-title`} className="space-y-4 border-t border-border pt-4">
      <h3 id={`${base}-title`} className="text-sm font-medium">When this model is out of usage</h3>
      {cleared}
      {isUnusable ? <Notice tone="bad">The saved fallback cannot be used: {problem}</Notice> : null}
      {form !== null ? <Warnings view={view} host={host} provider={form.provider} part="fallback" /> : null}
      <ModelFields base={base} form={form} onChange={change} disabled={disabled} open={open} help="Waiting loses nothing: summaries resume after the reset. A fallback must use a different service from the main model." fallback={{ lead, closedProvider: mainProvider }} />
      {form !== null ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={disabled || test.isPending} onClick={() => test.mutate(form)}>{test.isPending ? 'Testing…' : 'Test the fallback'}</Button>
          <span aria-live="polite" className="text-sm"><TestAnswer result={test.data} /></span>
        </div>
      ) : null}
      {test.isError ? <Notice tone="bad">{errorText(test.error)}</Notice> : null}
    </div>
  )
}

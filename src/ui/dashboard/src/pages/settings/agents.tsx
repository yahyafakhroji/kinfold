// Agents and summaries: which model turns each agent's sessions into memory.
// One form per agent, plus the default every agent without its own uses. A
// test sends one short fixed prompt to the chosen model and says whether it
// answered; no reply text and no key ever reach the page.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Notice } from '../../components/ui/notice'
import { Segmented } from '../../components/ui/segmented'
import { Skeleton } from '../../components/ui/skeleton'
import { api, errorText, get } from '../../lib/api'
import { agentName } from '../../lib/format'
import { useHubOnly } from '../../lib/queries'
import { ClaudeToken, showsClaudeToken } from './claude-token'
import { type FallbackDraft, FallbackSection, draftAfterMain, fallbackShown, fallbackToSend } from './fallback'
import { type AgentForm, ModelFields, type TestResult, TestAnswer, choiceBody, formOf, modelLabel } from './model-fields'
import { HubOnlyNote, Section } from './section'
import { type Choice, type SettingsView, Warnings, fallbackInUse, hasWarning, isStopped } from './warnings'

export type Mode = 'default' | 'save' | 'off'

const MODE_OPTIONS: readonly { value: Mode; label: string }[] = [
  { value: 'default', label: 'Default' },
  { value: 'save', label: 'Save' },
  { value: 'off', label: 'Off' },
]

export const MODE_HELP: Readonly<Record<Mode, string>> = {
  default: 'Memories after every turn, about one model call a minute while you work.',
  save: 'One summary when the session ends, so the fewest calls. Memories arrive after you stop: about 30 minutes after you stop, for OpenCode.',
  off: 'Capture only, no summaries. No model calls, and nothing new to recall.',
}

/** What the page shows: Off is `enabled: false`, otherwise the saved schedule. */
export function modeOf(row: { enabled: boolean; schedule?: string }): Mode {
  return !row.enabled ? 'off' : row.schedule === 'save' ? 'save' : 'default'
}

/** The line on a closed card. */
export function cardLine(row: Pick<Choice, 'enabled' | 'schedule' | 'provider' | 'model' | 'endpoint' | 'fallback'>): string {
  if (!row.enabled) return 'Capture only, no summaries'
  const fallback = row.fallback === undefined ? '' : ` · falls back to ${modelLabel(row.fallback)}`
  return `${modeOf(row) === 'save' ? 'Save' : 'Default'} · ${modelLabel(row)}${fallback}`
}

/** Off sends no schedule, so switching back restores the saved one. */
export function settingsBodyFor(form: AgentForm, mode: Mode): Record<string, unknown> {
  return { ...choiceBody(form), ...(mode === 'off' ? { enabled: false } : { enabled: true, schedule: mode }) }
}

interface Entry {
  host: string
  choice: Choice | null
  problem: string | null
}

/** The default's row as an agent that uses it gets it: the raw row does not say that its fallback cannot be used. */
function defaultChoice(view: SettingsView): Choice | null {
  const star = view.rows.find((row) => row.host === '*')
  if (star === undefined) return null
  const problem = view.effective.flatMap((entry) => ('settings' in entry && entry.settings.source === 'default-row' ? [entry.settings.fallbackProblem] : []))[0]
  return { ...star, source: 'host', ...(problem === undefined ? {} : { fallback: undefined, fallbackProblem: problem }) }
}

export function hostEntries(view: SettingsView): Entry[] {
  const hosts = view.effective.map((entry): Entry => ('settings' in entry
    ? { host: entry.host, choice: entry.settings, problem: null }
    : { host: entry.host, choice: view.rows.find((row) => row.host === entry.host) ?? null, problem: entry.error }))
  return [...hosts, { host: '*', choice: defaultChoice(view), problem: null }]
}

const SOURCE_SHORT: Readonly<Record<string, string>> = { host: 'set for this agent', 'default-row': 'from the default', 'built-in': 'built-in default' }
const BUILT_IN: Choice = { provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true }

/** What the person changed and has not saved. Null follows the daemon, so an untouched part never writes an old value back. */
interface Edits {
  form: AgentForm | null
  mode: Mode | null
  fallback: FallbackDraft | null
}

const NO_EDITS: Edits = { form: null, mode: null, fallback: null }

/** The edits a save leaves: a change made while it ran is not saved yet. */
function afterSave(current: Edits, sent: Edits, fallbackLeftOut: boolean): Edits {
  return {
    form: current.form === sent.form ? null : current.form,
    mode: current.mode === sent.mode ? null : current.mode,
    fallback: current.fallback === sent.fallback && !fallbackLeftOut ? null : current.fallback,
  }
}

function AgentCard({ entry, view, disabled }: { entry: Entry; view: SettingsView; disabled: boolean }) {
  const base = useId()
  const client = useQueryClient()
  const { host } = entry
  const start = entry.choice ?? BUILT_IN
  const [edits, setEdits] = useState<Edits>(NO_EDITS)
  const change = (part: Partial<Edits>) => setEdits((current) => ({ ...current, ...part }))
  const form = edits.form ?? formOf(start)
  const mode = edits.mode ?? modeOf(start)
  const savedForm = start.fallback === undefined ? null : formOf(start.fallback)
  const draft = edits.fallback ?? { form: savedForm, touched: false, dropped: false }
  const ownRow = view.rows.find((row) => row.host === host)
  const stored = ownRow?.fallback ?? start.fallback ?? null
  const inUse = fallbackInUse(view, host)
  const hasFallbacks = view.fallbacks !== undefined
  const problem = hasFallbacks ? start.fallbackProblem : undefined
  const shown = fallbackShown(form, mode, savedForm !== null || draft.form !== null || problem !== undefined)
  const fallbackBroken = start.enabled && (problem !== undefined || (start.fallback !== undefined && isStopped(view, start.fallback.provider)))
  const troubled = entry.problem !== null || hasWarning(view, host, start.provider) || fallbackBroken
  // The card's own toggle gates the Free lists: a saved Local or OpenRouter free row reads none on page load.
  const [open, setOpen] = useState(troubled)
  const changeMain = (next: AgentForm) => {
    if (next.provider === form.provider) return change({ form: next })
    const after = draftAfterMain(draft, stored, next.provider)
    change({ form: next, fallback: after.touched || after.dropped ? after : null })
  }
  const main = { host, ...settingsBodyFor(form, mode) }
  const { body: fallbackBody, leftOut } = hasFallbacks ? fallbackToSend(draft, { main: form, stored: stored?.provider ?? null, shown }) : { body: {}, leftOut: false }
  const save = useMutation({
    mutationFn: ({ body }: { body: Record<string, unknown>; edits: Edits; leftOut: boolean }) => api('PUT', '/observer/settings', body),
    onSuccess: async (_saved, sent) => {
      await client.invalidateQueries({ queryKey: ['/observer/settings'] })
      setEdits((current) => afterSave(current, sent.edits, sent.leftOut))
    },
  })
  const test = useMutation({ mutationFn: () => api<TestResult>('POST', '/observer/test', main) })
  const title = host === '*' ? 'Default for every other agent' : agentName(host)
  return (
    <details open={troubled} onToggle={(event) => setOpen(event.currentTarget.open)} className="group border-t border-border first:border-0">
      <summary className="flex cursor-pointer list-none flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3 hover:bg-surface-2/60">
        <span className="font-medium">{title}{modeOf(start) !== 'default' ? <Badge className="ml-2">{modeOf(start) === 'save' ? 'Save' : 'Off'}</Badge> : null}{inUse !== null ? <Badge className="ml-2">Using fallback</Badge> : null}{troubled ? <Badge tone="bad" className="ml-2">Needs a look</Badge> : null}</span>
        <span className="text-sm text-muted">{cardLine(start)}<span className="ml-2 text-xs">{entry.choice === null ? 'built-in default' : SOURCE_SHORT[entry.choice.source ?? 'host'] ?? ''}</span></span>
      </summary>
    <form className="space-y-4 pb-5" onSubmit={(event) => { event.preventDefault(); save.mutate({ body: { ...main, ...fallbackBody }, edits, leftOut }) }}>
      {entry.problem !== null ? <Notice tone="bad">This agent's setting cannot be used: {entry.problem}</Notice> : null}
      {inUse !== null ? <Notice>{inUse.line}</Notice> : null}
      <Warnings view={view} host={host} provider={form.provider} part="main" />
      <div className="space-y-1">
        <span id={`${base}-mode-label`} className="block text-sm font-medium">Summaries</span>
        <Segmented aria-labelledby={`${base}-mode-label`} aria-describedby={`${base}-mode-help`} value={mode} options={MODE_OPTIONS} onChange={(next) => change({ mode: next })} disabled={disabled} />
        <p id={`${base}-mode-help`} className="text-xs leading-relaxed text-muted">{MODE_HELP[mode]}</p>
      </div>
      <ModelFields base={base} form={form} onChange={changeMain} disabled={disabled || mode === 'off'} open={open} help="Where Kinfold sends a finished session to be summarized." />
      {hasFallbacks ? <FallbackSection view={view} host={host} draft={draft} onChange={(next) => change({ fallback: next })} mainProvider={form.provider} problem={problem} shown={shown} disabled={disabled} open={open} /> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" size="sm" disabled={disabled || save.isPending}>Save</Button>
        <Button size="sm" disabled={disabled || test.isPending} onClick={() => test.mutate()}>{test.isPending ? 'Testing…' : 'Test this model'}</Button>
        <span aria-live="polite" className="text-sm">
          {save.isSuccess && save.variables.leftOut ? <span>Saved without the fallback, which is not finished. To complete it, choose Default or Save and a main model that does not run on this machine.</span> : null}
          {save.isSuccess && !save.variables.leftOut ? <span className="text-good">Saved. It applies from the next session summary.</span> : null}
          <TestAnswer result={test.data} />
        </span>
      </div>
      {save.isError ? <Notice tone="bad">{errorText(save.error)}</Notice> : null}
      {test.isError ? <Notice tone="bad">{errorText(test.error)}</Notice> : null}
    </form>
    </details>
  )
}

export function AgentsSection() {
  const { hubOnly, hub } = useHubOnly()
  const view = useQuery({ queryKey: ['/observer/settings'], queryFn: () => get<SettingsView>('/observer/settings') })
  return (
    <Section id="agents" title="Agents and summaries" intro="After each session, Kinfold asks a model to write down what is worth remembering. Choose how often, which model, and what happens when that model is out of usage. Open an agent to change it. If the model fails, the session waits and nothing is lost.">
      {hubOnly ? <HubOnlyNote hub={hub} /> : null}
      {view.isError ? <Notice tone="bad">{errorText(view.error)}</Notice> : null}
      {view.data !== undefined && showsClaudeToken(view.data) ? <ClaudeToken auth={view.data.claudeAuth ?? 'unknown'} disabled={hubOnly} /> : null}
      {view.data === undefined ? <Skeleton className="h-40 w-full" /> : <div>{hostEntries(view.data).map((entry) => <AgentCard key={entry.host} entry={entry} view={view.data} disabled={hubOnly} />)}</div>}
    </Section>
  )
}

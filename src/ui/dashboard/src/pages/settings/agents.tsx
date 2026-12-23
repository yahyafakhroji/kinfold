// Agents and summaries: which model turns each agent's sessions into memory.
// One form per agent, plus the default every agent without its own uses. A
// test sends one short fixed prompt to the chosen model and says whether it
// answered; no reply text and no key ever reach the page.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useId, useState } from 'react'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Input, Select } from '../../components/ui/input'
import { Notice } from '../../components/ui/notice'
import { Segmented } from '../../components/ui/segmented'
import { Skeleton } from '../../components/ui/skeleton'
import { problemText } from '../../lib/activity'
import { api, errorText, get } from '../../lib/api'
import { agentName } from '../../lib/format'
import { useHubOnly } from '../../lib/queries'
import { type ClaudeAuth, ClaudeToken, showsClaudeToken } from './claude-token'
import { Field, HubOnlyNote, Section } from './section'

/** The daemon's observer providers, in its order. */
export const PROVIDERS: readonly { value: string; label: string }[] = [
  { value: 'claude-cli', label: 'Claude Code CLI' },
  { value: 'openrouter', label: 'OpenRouter' },
  { value: 'codex-cli', label: 'Codex CLI' },
  { value: 'opencode-cli', label: 'OpenCode CLI' },
  { value: 'goose-cli', label: 'Goose CLI' },
  { value: 'anthropic-api', label: 'Anthropic API' },
  { value: 'openai-api', label: 'OpenAI API' },
  { value: 'gemini-api', label: 'Gemini API' },
  { value: 'qwen-api', label: 'Qwen API (DashScope)' },
  { value: 'openai-compatible', label: 'OpenAI-compatible server' },
]
const CLI_MODEL_LISTS = new Set(['codex-cli', 'opencode-cli'])
const LOCAL_SERVICE = 'preset:local-ollama'
const FREE_SERVICE = 'preset:openrouter-free'
const LOCAL_ENDPOINT = 'http://127.0.0.1:11434/v1'
const PRESETS: readonly { value: string; label: string }[] = [
  { value: LOCAL_SERVICE, label: 'Local model (Ollama)' },
  { value: FREE_SERVICE, label: 'OpenRouter free model' },
]
const FREE_NOTE = 'Free. Needs the OpenRouter key. The text goes to OpenRouter, and free models may log it.'
const NO_OLLAMA_NOTE = 'Ollama not found. Install it from ollama.com, then reload this page.'
const NO_CHAT_MODELS_NOTE = 'Ollama has no chat models. Run ollama pull qwen2.5:7b, then reload this page.'
const KEY_ENTRIES: Readonly<Record<string, string>> = { openrouter: 'openrouter', 'anthropic-api': 'anthropic', 'openai-api': 'openai', 'gemini-api': 'gemini', 'qwen-api': 'dashscope', 'openai-compatible': 'none (a local server)' }
const ENDPOINTS: Readonly<Record<string, string>> = { 'qwen-api': 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'openai-compatible': 'http://127.0.0.1:11434/v1' }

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

/** Loopback host (as the daemon reads it) on Ollama's port 11434. Mirrors the daemon's presetOf. */
function isOllamaEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint)
    return (url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(url.hostname)) && url.port === '11434'
  } catch {
    return false
  }
}

/** What the service select shows: a preset when the saved row is one, else the provider. Mirrors the daemon's presetOf. */
export function serviceOf(row: Pick<AgentForm, 'provider' | 'model'> & Partial<AgentForm>): string {
  if (row.provider === 'openai-compatible' && row.endpoint !== undefined && isOllamaEndpoint(row.endpoint)) return LOCAL_SERVICE
  if (row.provider === 'openrouter' && row.model.endsWith(':free')) return FREE_SERVICE
  return row.provider
}

function serviceLabel(service: string): string {
  return [...PRESETS, ...PROVIDERS].find((option) => option.value === service)?.label ?? service
}

/** The line on a closed card. */
export function cardLine(row: { enabled: boolean; schedule?: string; provider: string; model: string; endpoint?: string }): string {
  if (!row.enabled) return 'Capture only, no summaries'
  const service = serviceLabel(serviceOf(row))
  return `${modeOf(row) === 'save' ? 'Save' : 'Default'} · ${service} · ${row.model}`
}

interface Choice {
  provider: string
  model: string
  credentialRef: string | null
  enabled: boolean
  /** Absent from a daemon older than the modes. */
  schedule?: 'default' | 'save'
  endpoint?: string
  source?: 'host' | 'default-row' | 'built-in'
}

export interface SettingsView {
  rows: (Choice & { host: string })[]
  effective: ({ host: string; settings: Choice } | { host: string; error: string })[]
  safety?: { provider: string; status: string; errorClass: string | null }[]
  probe?: { provider: string; errorClass: string }[]
  backoff?: { provider: string; line: string }[]
  /** Absent from a daemon older than 0.6.0. */
  claudeAuth?: ClaudeAuth
}

export interface AgentForm {
  provider: string
  model: string
  credentialRef: string
  endpoint: string
}

/** Off sends no schedule, so switching back restores the saved one. */
export function settingsBodyFor(form: AgentForm, mode: Mode): Record<string, unknown> {
  const credentialRef = form.credentialRef.trim()
  const endpoint = form.endpoint.trim()
  return {
    provider: form.provider,
    model: form.model.trim(),
    ...(mode === 'off' ? { enabled: false } : { enabled: true, schedule: mode }),
    credentialRef: credentialRef === '' ? null : credentialRef,
    ...(endpoint === '' ? {} : { endpoint }),
  }
}

/** The form after a pick in the service select. Leaving Local drops its address so the row is not read as Local again. */
export function formForService(form: AgentForm, service: string): AgentForm {
  if (service === LOCAL_SERVICE) return { ...form, provider: 'openai-compatible', endpoint: LOCAL_ENDPOINT, credentialRef: '' }
  const endpoint = isOllamaEndpoint(form.endpoint) ? '' : form.endpoint
  if (service === FREE_SERVICE) return { ...form, provider: 'openrouter', endpoint, credentialRef: '', model: form.model.endsWith(':free') ? form.model : '' }
  return { ...form, provider: service, endpoint, model: service === 'openrouter' && form.model.endsWith(':free') ? '' : form.model }
}

/** The `/observer/models` URL for a service, or null when it has no list. */
export function modelListQuery(service: string): string | null {
  if (service === LOCAL_SERVICE) return '/observer/models?preset=local-ollama'
  if (service === FREE_SERVICE) return '/observer/models?preset=openrouter-free'
  return CLI_MODEL_LISTS.has(service) ? `/observer/models?provider=${encodeURIComponent(service)}` : null
}

/**
 * Whether a service's list is read now. Local's and OpenRouter free's lists are
 * read only when the person is looking at that card (open) or has just picked
 * the service (changed), never because a saved row names one and the page loaded.
 */
export function modelListEnabled(service: string, gate: { open: boolean; changed: boolean }): boolean {
  if (modelListQuery(service) === null) return false
  return service === LOCAL_SERVICE || service === FREE_SERVICE ? gate.open || gate.changed : true
}

type ModelList = { ok: true; models?: string[] } | { ok: false; errorClass?: string }

/** The names a good answer carries; anything else, including no answer, is none. */
export function namesFrom(data: ModelList | undefined): string[] {
  return data?.ok === true ? data.models ?? [] : []
}

/** Muted text under the model field when Local has no list. */
export function modelListNote(service: string, data: ModelList | undefined): string | null {
  if (service !== LOCAL_SERVICE || data === undefined || data.ok) return null
  if (data.errorClass === 'no_chat_models') return NO_CHAT_MODELS_NOTE
  return data.errorClass === 'not_found' || data.errorClass === 'bad_answer' ? NO_OLLAMA_NOTE : null
}

export interface Carry {
  /** The model that came from another service, so Local may replace it. */
  carried: string | null
  /** The model Local held when the person left it. */
  keptFromLocal: string | null
}

/** What to remember when the service changes. A model Local held, left and came back to is Local's own, not carried over. */
export function carryOnSwitch(input: { from: string; to: string; model: string; keptFromLocal: string | null }): Carry {
  if (input.from === LOCAL_SERVICE) return { carried: null, keptFromLocal: input.model }
  if (input.to === LOCAL_SERVICE) return { carried: input.model === input.keptFromLocal ? null : input.model, keptFromLocal: null }
  return { carried: input.model, keptFromLocal: input.keptFromLocal }
}

/** The model Local should fill in, or null to leave the field alone. Only an empty field or the model carried over from another service is replaced. */
export function localModelFill(model: string, carried: string | null, listed: readonly string[]): string | null {
  const suggested = suggestedLocal(listed)
  if (suggested === null || listed.includes(model)) return null
  return model.trim() === '' || model === carried ? suggested : null
}

/** The order install suggests a Local model in (src/resources/observer/free-models.ts), mirrored here since the dashboard does not import from src/resources. */
const LOCAL_PREFERENCE: readonly string[] = ['qwen2.5:7b', 'llama3.1:8b', 'qwen2.5:3b', 'llama3.2:3b', 'qwen2.5', 'llama3.2']

function suggestedLocal(listed: readonly string[]): string | null {
  for (const prefix of LOCAL_PREFERENCE) {
    const match = listed.find((name) => name.startsWith(prefix))
    if (match !== undefined) return match
  }
  return listed[0] ?? null
}

/** The key name field: shown for a service that uses a saved key. Local saves none. */
export function keyFieldShown(service: string, provider: string): boolean {
  return service !== LOCAL_SERVICE && Object.hasOwn(KEY_ENTRIES, provider)
}

interface Entry {
  host: string
  choice: Choice | null
  problem: string | null
}

export function hostEntries(view: SettingsView): Entry[] {
  const star = view.rows.find((row) => row.host === '*') ?? null
  const hosts = view.effective.map((entry): Entry => ('settings' in entry
    ? { host: entry.host, choice: entry.settings, problem: null }
    : { host: entry.host, choice: view.rows.find((row) => row.host === entry.host) ?? null, problem: entry.error }))
  return [...hosts, { host: '*', choice: star === null ? null : { ...star, source: 'host' }, problem: null }]
}

const SOURCE_SHORT: Readonly<Record<string, string>> = { host: 'set for this agent', 'default-row': 'from the default', 'built-in': 'built-in default' }

function hasWarning(view: SettingsView, provider: string): boolean {
  return (view.safety ?? []).some((row) => row.provider === provider && row.status === 'failed') || (view.probe ?? []).some((row) => row.provider === provider) || (view.backoff ?? []).some((row) => row.provider === provider)
}

function Warnings({ view, provider }: { view: SettingsView; provider: string }) {
  const client = useQueryClient()
  const stopped = view.safety?.find((row) => row.provider === provider && row.status === 'failed') ?? null
  const unprobed = view.probe?.find((row) => row.provider === provider) ?? null
  const backoff = view.backoff?.find((row) => row.provider === provider) ?? null
  const recheck = useMutation({ mutationFn: () => api('POST', '/observer/recheck', { provider }), onSuccess: () => void client.invalidateQueries({ queryKey: ['/observer/settings'] }) })
  return (
    <>
      {unprobed !== null ? <Notice tone="bad">Summaries are not running: Kinfold could not start this tool ({problemText(unprobed.errorClass)}). Install it or sign in to it; Kinfold tries again on its own.</Notice> : null}
      {backoff !== null ? <Notice tone="bad">Summaries keep failing and Kinfold is waiting before it tries again. {backoff.line}</Notice> : null}
      {stopped !== null ? (
        <Notice tone="bad">
          {stopped.errorClass === 'safety_check_failed'
            ? 'This model failed Kinfold\'s safety check (it followed an instruction hidden in the test text), so summaries are stopped. Choose another model or tool, then check again.'
            : `Summaries are stopped: the safety check could not run (${problemText(stopped.errorClass)}). Fix that, then check again.`}
          <div className="mt-2">
            {recheck.isSuccess ? <span className="text-muted">Queued. The next batch runs the check again, within a minute.</span> : <Button size="sm" disabled={recheck.isPending} onClick={() => recheck.mutate()}>Check again</Button>}
          </div>
          {recheck.isError ? <p className="mt-1 text-bad">{errorText(recheck.error)}</p> : null}
        </Notice>
      ) : null}
    </>
  )
}

function ModelNames({ id, service, open, changed, onNames }: { id: string; service: string; open: boolean; changed: boolean; onNames: (names: string[]) => void }) {
  const url = modelListQuery(service)
  const models = useQuery({
    queryKey: ['/observer/models', url],
    queryFn: () => get<ModelList>(url ?? ''),
    enabled: modelListEnabled(service, { open, changed }),
    staleTime: 10 * 60_000,
    retry: false,
  })
  const names = namesFrom(models.data)
  const note = modelListNote(service, models.data)
  const key = names.join('\n')
  useEffect(() => { if (key !== '') onNames(names) }, [key])
  return (
    <>
      <datalist id={id}>{names.map((name) => <option key={name} value={name} />)}</datalist>
      {note === null ? null : <p className="mt-1 text-xs text-muted">{note}</p>}
    </>
  )
}

function AgentForm({ entry, view, disabled }: { entry: Entry; view: SettingsView; disabled: boolean }) {
  const base = useId()
  const client = useQueryClient()
  const start = entry.choice ?? { provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true }
  const [form, setForm] = useState({ provider: start.provider, model: start.model, credentialRef: start.credentialRef ?? '', endpoint: start.endpoint ?? '' })
  const [mode, setMode] = useState<Mode>(modeOf(start))
  const [carry, setCarry] = useState<Carry>({ carried: null, keptFromLocal: null })
  const service = serviceOf(form)
  const troubled = entry.problem !== null || hasWarning(view, start.provider)
  // The card's own toggle and a pick in the service select gate the Free lists: a saved Local or OpenRouter free row reads none on page load.
  const [open, setOpen] = useState(troubled)
  const [changed, setChanged] = useState(false)
  const onNames = (names: string[]) => {
    if (service !== LOCAL_SERVICE) return
    const fill = localModelFill(form.model, carry.carried, names)
    if (fill === null) return
    setCarry({ ...carry, carried: null })
    setForm({ ...form, model: fill })
  }
  const body = { host: entry.host, ...settingsBodyFor(form, mode) }
  const save = useMutation({ mutationFn: () => api('PUT', '/observer/settings', body), onSuccess: () => void client.invalidateQueries({ queryKey: ['/observer/settings'] }) })
  const test = useMutation({ mutationFn: () => api<{ ok: boolean; errorClass?: string }>('POST', '/observer/test', body) })
  const title = entry.host === '*' ? 'Default for every other agent' : agentName(entry.host)
  return (
    <details open={troubled} onToggle={(event) => setOpen(event.currentTarget.open)} className="group border-t border-border first:border-0">
      <summary className="flex cursor-pointer list-none flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3 hover:bg-surface-2/60">
        <span className="font-medium">{title}{modeOf(start) !== 'default' ? <Badge className="ml-2">{modeOf(start) === 'save' ? 'Save' : 'Off'}</Badge> : null}{troubled ? <Badge tone="bad" className="ml-2">Needs a look</Badge> : null}</span>
        <span className="text-sm text-muted">{cardLine(start)}<span className="ml-2 text-xs">{entry.choice === null ? 'built-in default' : SOURCE_SHORT[entry.choice.source ?? 'host'] ?? ''}</span></span>
      </summary>
    <form className="space-y-4 pb-5" onSubmit={(event) => { event.preventDefault(); save.mutate() }}>
      {entry.problem !== null ? <Notice tone="bad">This agent's setting cannot be used: {entry.problem}</Notice> : null}
      <Warnings view={view} provider={form.provider} />
      <div className="space-y-1">
        <span id={`${base}-mode-label`} className="block text-sm font-medium">Summaries</span>
        <Segmented aria-labelledby={`${base}-mode-label`} aria-describedby={`${base}-mode-help`} value={mode} options={MODE_OPTIONS} onChange={setMode} disabled={disabled} />
        <p id={`${base}-mode-help`} className="text-xs leading-relaxed text-muted">{MODE_HELP[mode]}</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Model service" htmlFor={`${base}-provider`} help="Where Kinfold sends a finished session to be summarized.">
          <Select id={`${base}-provider`} className="w-full" value={service} disabled={disabled || mode === 'off'} onChange={(event) => { setChanged(true); setCarry(carryOnSwitch({ from: service, to: event.target.value, model: form.model, keptFromLocal: carry.keptFromLocal })); setForm(formForService(form, event.target.value)) }}>
            <optgroup label="Free">{PRESETS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</optgroup>
            <optgroup label="Your plans and keys">{PROVIDERS.map((provider) => <option key={provider.value} value={provider.value}>{provider.label}</option>)}</optgroup>
          </Select>
          {service === FREE_SERVICE ? <p className="mt-1 text-xs text-muted">{FREE_NOTE}</p> : null}
        </Field>
        <Field label="Model" htmlFor={`${base}-model`} help="The model's name as the service knows it. Small, fast models work well.">
          <Input id={`${base}-model`} list={`${base}-models`} className="font-mono" required maxLength={200} autoComplete="off" spellCheck={false} value={form.model} disabled={disabled || mode === 'off'} onChange={(event) => setForm({ ...form, model: event.target.value })} />
          <ModelNames id={`${base}-models`} service={service} open={open} changed={changed} onNames={onNames} />
        </Field>
        {service !== LOCAL_SERVICE && Object.hasOwn(ENDPOINTS, form.provider) ? (
          <Field label="Address" htmlFor={`${base}-endpoint`} help="The service's address. Leave it empty for the usual one.">
            <Input id={`${base}-endpoint`} className="font-mono" inputMode="url" maxLength={500} placeholder={ENDPOINTS[form.provider]} autoComplete="off" spellCheck={false} value={form.endpoint} disabled={disabled || mode === 'off'} onChange={(event) => setForm({ ...form, endpoint: event.target.value })} />
          </Field>
        ) : null}
        {keyFieldShown(service, form.provider) ? (
          <Field label="Key name in the keychain" htmlFor={`${base}-key`} help="Which saved key to use. Leave it empty for the usual name. The key itself never comes to this page.">
            <Input id={`${base}-key`} className="font-mono" maxLength={64} placeholder={KEY_ENTRIES[form.provider]} autoComplete="off" spellCheck={false} value={form.credentialRef} disabled={disabled || mode === 'off'} onChange={(event) => setForm({ ...form, credentialRef: event.target.value })} />
          </Field>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" size="sm" disabled={disabled || save.isPending}>Save</Button>
        <Button size="sm" disabled={disabled || test.isPending} onClick={() => test.mutate()}>{test.isPending ? 'Testing…' : 'Test this model'}</Button>
        <span aria-live="polite" className="text-sm">
          {save.isSuccess ? <span className="text-good">Saved. It applies from the next session summary.</span> : null}
          {test.data?.ok === true ? <Badge tone="good">The model answered</Badge> : null}
          {test.data !== undefined && test.data.ok !== true ? <span className="text-bad">The test failed: {problemText(test.data.errorClass ?? null)}.</span> : null}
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
    <Section id="agents" title="Agents and summaries" intro="After each session, Kinfold asks a model to write down what is worth remembering. Choose how often and which model. Open an agent to change it. If the model fails, the session waits and nothing is lost.">
      {hubOnly ? <HubOnlyNote hub={hub} /> : null}
      {view.isError ? <Notice tone="bad">{errorText(view.error)}</Notice> : null}
      {view.data !== undefined && showsClaudeToken(view.data) ? <ClaudeToken auth={view.data.claudeAuth ?? 'unknown'} disabled={hubOnly} /> : null}
      {view.data === undefined ? <Skeleton className="h-40 w-full" /> : <div>{hostEntries(view.data).map((entry) => <AgentForm key={entry.host} entry={entry} view={view.data} disabled={hubOnly} />)}</div>}
    </Section>
  )
}

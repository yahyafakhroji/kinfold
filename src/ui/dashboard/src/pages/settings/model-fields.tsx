// The fields that choose a model: the service, the model with its list, and
// the address and key name a service needs. An agent's main model and its
// fallback use the same ones.

import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { Badge } from '../../components/ui/badge'
import { Input, Select } from '../../components/ui/input'
import { problemText } from '../../lib/activity'
import { get } from '../../lib/api'
import { Field } from './section'

/** A model as the daemon stores it, main or fallback. */
export interface ModelChoice {
  provider: string
  model: string
  credentialRef?: string | null
  endpoint?: string
}

export interface AgentForm {
  provider: string
  model: string
  credentialRef: string
  endpoint: string
}

export function formOf(choice: ModelChoice): AgentForm {
  return { provider: choice.provider, model: choice.model, credentialRef: choice.credentialRef ?? '', endpoint: choice.endpoint ?? '' }
}

/** The model part of a request body. */
export function choiceBody(form: AgentForm): Record<string, unknown> {
  const credentialRef = form.credentialRef.trim()
  const endpoint = form.endpoint.trim()
  return { provider: form.provider, model: form.model.trim(), credentialRef: credentialRef === '' ? null : credentialRef, ...(endpoint === '' ? {} : { endpoint }) }
}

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

/** The address when its host is this machine, as the daemon reads it (src/resources/observer/endpoint.ts). */
function loopbackUrl(endpoint: string): URL | null {
  try {
    const url = new URL(endpoint)
    return url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(url.hostname) ? url : null
  } catch {
    return null
  }
}

export function isLoopbackEndpoint(endpoint: string): boolean {
  return loopbackUrl(endpoint) !== null
}

/** Loopback host on Ollama's port 11434. Mirrors the daemon's presetOf. */
function isOllamaEndpoint(endpoint: string): boolean {
  return loopbackUrl(endpoint)?.port === '11434'
}

/** Whether the daemon would take it: a model, and an address for a service that needs one. */
export function isComplete(form: AgentForm): boolean {
  return form.model.trim() !== '' && (!Object.hasOwn(ENDPOINTS, form.provider) || form.endpoint.trim() !== '')
}

/** What the service select shows: a preset when the saved row is one, else the provider. Mirrors the daemon's presetOf. */
export function serviceOf(row: Pick<AgentForm, 'provider' | 'model'> & Partial<AgentForm>): string {
  if (row.provider === 'openai-compatible' && row.endpoint !== undefined && isOllamaEndpoint(row.endpoint)) return LOCAL_SERVICE
  if (row.provider === 'openrouter' && row.model.endsWith(':free')) return FREE_SERVICE
  return row.provider
}

/** The service as the select names it, and the model. */
export function modelLabel(row: ModelChoice): string {
  const service = serviceOf({ provider: row.provider, model: row.model, endpoint: row.endpoint })
  return `${[...PRESETS, ...PROVIDERS].find((option) => option.value === service)?.label ?? service} · ${row.model}`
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

const EMPTY_FORM: AgentForm = { provider: '', model: '', credentialRef: '', endpoint: '' }

/** Options before the services that name none, such as waiting. */
export interface LeadOptions {
  options: readonly { value: string; label: string }[]
  value: string
  onPick: (value: string) => void
}

export interface ModelFieldsProps {
  /** Prefix for the fields' ids. */
  base: string
  /** Null while a lead option is picked: only the service select shows. */
  form: AgentForm | null
  onChange: (form: AgentForm) => void
  disabled: boolean
  /** Whether the person is looking at the card, which lets the Free lists be read. */
  open: boolean
  help: string
  /** The fallback's labels say so, since both sets of fields are in one form. */
  fallback?: { lead: LeadOptions; closedProvider: string }
}

export function ModelFields({ base, form, onChange, disabled, open, help, fallback }: ModelFieldsProps) {
  const [carry, setCarry] = useState<Carry>({ carried: null, keptFromLocal: null })
  const [changed, setChanged] = useState(false)
  const service = form === null ? fallback?.lead.value ?? '' : serviceOf(form)
  const label = (name: string): string => (fallback === undefined ? name : `Fallback ${name.charAt(0).toLowerCase()}${name.slice(1)}`)
  const closed = (option: string): boolean => fallback !== undefined && formForService(EMPTY_FORM, option).provider === fallback.closedProvider
  const pick = (next: string) => {
    if (fallback?.lead.options.some((option) => option.value === next) === true) return fallback.lead.onPick(next)
    const current = form ?? EMPTY_FORM
    setChanged(true)
    setCarry(carryOnSwitch({ from: service, to: next, model: current.model, keptFromLocal: carry.keptFromLocal }))
    onChange(formForService(current, next))
  }
  const onNames = (names: string[]) => {
    if (form === null || service !== LOCAL_SERVICE) return
    const fill = localModelFill(form.model, carry.carried, names)
    if (fill === null) return
    setCarry({ ...carry, carried: null })
    onChange({ ...form, model: fill })
  }
  const options = (list: readonly { value: string; label: string }[]) => list.map((option) => <option key={option.value} value={option.value} disabled={closed(option.value)}>{option.label}</option>)
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label={fallback === undefined ? 'Model service' : 'Fallback service'} htmlFor={`${base}-provider`} help={help}>
        <Select id={`${base}-provider`} className="w-full" value={service} disabled={disabled} onChange={(event) => pick(event.target.value)}>
          {fallback?.lead.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          <optgroup label="Free">{options(PRESETS)}</optgroup>
          <optgroup label="Your plans and keys">{options(PROVIDERS)}</optgroup>
        </Select>
        {service === FREE_SERVICE ? <p className="mt-1 text-xs text-muted">{FREE_NOTE}</p> : null}
      </Field>
      {form === null ? null : (
        <>
          <Field label={label('Model')} htmlFor={`${base}-model`} help="The model's name as the service knows it. Small, fast models work well.">
            <Input id={`${base}-model`} list={`${base}-models`} className="font-mono" required maxLength={200} autoComplete="off" spellCheck={false} value={form.model} disabled={disabled} onChange={(event) => onChange({ ...form, model: event.target.value })} />
            <ModelNames id={`${base}-models`} service={service} open={open} changed={changed} onNames={onNames} />
          </Field>
          {service !== LOCAL_SERVICE && Object.hasOwn(ENDPOINTS, form.provider) ? (
            <Field label={label('Address')} htmlFor={`${base}-endpoint`} help="The service's address. This service needs one; the greyed text is only an example.">
              <Input id={`${base}-endpoint`} className="font-mono" inputMode="url" maxLength={500} placeholder={ENDPOINTS[form.provider]} autoComplete="off" spellCheck={false} value={form.endpoint} disabled={disabled} onChange={(event) => onChange({ ...form, endpoint: event.target.value })} />
            </Field>
          ) : null}
          {keyFieldShown(service, form.provider) ? (
            <Field label={label('Key name in the keychain')} htmlFor={`${base}-key`} help="Which saved key to use. Leave it empty for the usual name. The key itself never comes to this page.">
              <Input id={`${base}-key`} className="font-mono" maxLength={64} placeholder={KEY_ENTRIES[form.provider]} autoComplete="off" spellCheck={false} value={form.credentialRef} disabled={disabled} onChange={(event) => onChange({ ...form, credentialRef: event.target.value })} />
            </Field>
          ) : null}
        </>
      )}
    </div>
  )
}

export interface TestResult {
  ok: boolean
  errorClass?: string
}

export function TestAnswer({ result }: { result: TestResult | undefined }) {
  if (result === undefined) return null
  return result.ok ? <Badge tone="good">The model answered</Badge> : <span className="text-bad">The test failed: {problemText(result.errorClass ?? null)}.</span>
}

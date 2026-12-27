// How numbers, times, agents and saved-token figures read on the page. Every
// sentence a page shows about tokens saved comes from savedLabel(), so the
// measured and estimated figures are worded the same way everywhere.

import type { Comparison, Measured, Saved } from './types'

const AGENTS: Readonly<Record<string, string>> = {
  'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode', cursor: 'Grok Build (Cursor)', 'kilo-code': 'Kilo Code', 'gemini-cli': 'Gemini CLI',
  'qwen-code': 'Qwen Code', 'factory-droid': 'Factory Droid', devin: 'Devin', cline: 'Cline', copilot: 'GitHub Copilot', antigravity: 'Antigravity',
  junie: 'Junie', kiro: 'Kiro', amp: 'Amp', 'kimi-code': 'Kimi Code', auggie: 'Auggie', goose: 'Goose', crush: 'Crush', zed: 'Zed', continue: 'Continue', warp: 'Warp', grok: 'Grok CLI',
  user: 'You',
}

export function agentName(host: string | null): string {
  if (host === null) return 'An agent'
  return AGENTS[host] ?? host
}

// Marks that turn the reading direction around, and marks that take up no space at all. Joiners (U+200C, U+200D) stay: Persian words and emoji are written with them.
const HIDDEN = /[\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g

/** Stored text without the characters a reader cannot see and that could reorder what they do see; line breaks stay. */
export function visibleText(text: string): string {
  return text.replace(HIDDEN, '')
}

const numberFormat = new Intl.NumberFormat('en')

export function count(n: number): string {
  return numberFormat.format(n)
}

/** "1 memory", "3 memories". */
export function plural(n: number, one: string, many: string): string {
  return `${count(n)} ${n === 1 ? one : many}`
}

/** Tokens rounded to what a reader can take in: 182,000 rather than 181,937. */
export function tokens(n: number): string {
  const size = Math.abs(n)
  const step = size >= 100_000 ? 1_000 : size >= 10_000 ? 100 : size >= 1_000 ? 10 : 1
  return count(Math.round(n / step) * step)
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

export function ago(at: number, now: number = Date.now()): string {
  const gap = Math.max(0, now - at)
  if (gap < MINUTE) return 'just now'
  if (gap < HOUR) return `${Math.floor(gap / MINUTE)} min ago`
  if (gap < DAY) return `${plural(Math.floor(gap / HOUR), 'hour', 'hours')} ago`
  if (gap < 30 * DAY) return `${plural(Math.floor(gap / DAY), 'day', 'days')} ago`
  return dateOnly(at)
}

const timeFormat = new Intl.DateTimeFormat('en', { hour: '2-digit', minute: '2-digit', hour12: false })
const dateFormat = new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', year: 'numeric' })
const shortDateFormat = new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short' })

export function dateOnly(at: number): string {
  return dateFormat.format(at)
}

/** "Today 09:12", "Yesterday 17:02", "3 Nov 14:20". */
export function when(at: number, now: number = Date.now()): string {
  const day = (time: number): number => Math.floor((time - new Date(time).getTimezoneOffset() * MINUTE) / DAY)
  const gap = day(now) - day(at)
  const clock = timeFormat.format(at)
  if (gap === 0) return `Today ${clock}`
  if (gap === 1) return `Yesterday ${clock}`
  const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear()
  return `${sameYear ? shortDateFormat.format(at) : dateFormat.format(at)} ${clock}`
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = n / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

export type Tone = 'good' | 'quiet' | 'bad'

export interface SavedLabel {
  /** The figure itself, or a short phrase where there is none. */
  text: string
  /** Where the figure comes from, shown beside it. */
  source: string
  tone: Tone
  /** The one sentence the info button shows. */
  explain: string
}

const MEASURED_EXPLAIN = 'Measured: Kinfold compared turns where the impact test held memory back with your other turns, and multiplied the typical difference by the prompts of this session it applies to.'
const ESTIMATE_EXPLAIN = 'Estimate: what it cost to write the memories this session was given, less what it cost to read them. It is an upper bound until the impact test has measured your own turns.'

export function savedLabel(saved: Saved): SavedLabel {
  if (saved.kind === 'none' && saved.reason === 'agent-folder') return { text: '—', source: 'left out', tone: 'quiet', explain: 'This session ran in the agent\'s own folder, where a plugin works rather than you, so Kinfold does not count it.' }
  if (saved.kind === 'none' && saved.reason === 'no-prompt-memory') return { text: '—', source: 'no memory used', tone: 'quiet', explain: 'No prompt of this session was given memory, so the measured figure does not apply to it.' }
  if (saved.kind === 'none') return { text: '—', source: 'no memory used', tone: 'quiet', explain: 'This session was not given any memory, so nothing could be saved.' }
  if (saved.kind === 'estimate') {
    return { text: `up to ~${tokens(saved.tokens)}`, source: saved.partial ? 'estimate, partial' : 'estimate', tone: 'quiet', explain: `${ESTIMATE_EXPLAIN}${saved.partial ? ' Some of the memories were written before Kinfold recorded what they cost, so they are left out.' : ''}` }
  }
  const turns = plural(saved.turnsCompared, 'turn', 'turns')
  if (saved.status === 'no-difference') return { text: 'No measurable saving yet', source: `measured, ${turns} compared`, tone: 'quiet', explain: `${MEASURED_EXPLAIN} So far the difference is within normal variation.` }
  if (saved.status === 'cost') return { text: `Cost ~${tokens(Math.abs(saved.tokens ?? 0))} more`, source: `measured, ${turns} compared`, tone: 'bad', explain: `${MEASURED_EXPLAIN} For this agent, turns with memory have used more tokens.` }
  return { text: `~${tokens(saved.tokens ?? 0)}`, source: `measured, ${turns} compared`, tone: 'good', explain: MEASURED_EXPLAIN }
}

/** The plain sentence for one agent's impact test result. */
export function measuredSentence(host: string, result: Measured): string {
  const agent = agentName(host)
  if (result.status === 'not-enough') {
    return `${agent}: not enough turns yet. The test needs ${result.minSample} normal turns and ${result.minSample} with memory held back; it has ${count(result.normal)} and ${count(result.heldOut)}.`
  }
  const compared = `${count(result.heldOut + result.normal)} turns compared`
  if (result.status === 'no-difference') return `${agent}: no measurable saving yet (${compared}; the difference is within normal variation).`
  if (result.status === 'cost') return `${agent}: memory cost about ${tokens(-result.perTurn)} more tokens per turn (measured, ${compared}).`
  return `${agent}: memory saved about ${tokens(result.perTurn)} tokens per turn (measured, ${compared}).`
}

/** Which turns the impact test compares, in a sentence or two; null when the answer does not say (an older hub). */
export function comparisonNote(comparison: Partial<Comparison> | undefined): string | null {
  if (comparison?.basis === undefined || comparison.ready === undefined || comparison.minSample === undefined) return null
  if (comparison.basis === 'memory-ready') return 'The test compares only turns where Kinfold had memory to give.'
  const { ready, minSample } = comparison
  return `The test compares every turn for now, also those where Kinfold had no memory to give, and they blur the result. It will compare only turns with memory to give once there are enough: Kinfold has ${count(ready.normal)} normal ${ready.normal === 1 ? 'turn' : 'turns'} and ${count(ready.heldOut)} held back so far, and needs ${minSample} of each.`
}

const DEVICE_LOCAL = 'local'

/** A session's device as a person names it. */
export function deviceName(device: string | null, names: ReadonlyMap<string, string>, hubName: string | null = null, recordedSince: number | null = null): string {
  if (device === null) return recordedSince === null ? 'Not recorded' : `Not recorded before ${dateOnly(recordedSince)}`
  if (device === DEVICE_LOCAL) return hubName ?? 'This computer'
  return names.get(device) ?? device
}

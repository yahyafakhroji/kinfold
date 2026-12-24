// Renders the agent summary and support table in README.md from the install
// profiles, so neither can drift from what install wires:
// `bun tools/gen-agent-table.ts` rewrites the sections between the markers, and
// `--check` exits 1 when README.md differs from what the profiles render.

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { builtProfiles } from '../src/plugins/agents/install-profiles'
import { type AgentProfile, type Capabilities, capabilitySummary } from '../src/plugins/agents/profile'
import type { OsName } from '../src/system/platform/platform'

export class AgentTableError extends Error {
  override name = 'AgentTableError'
}

export const README_PATH = join(import.meta.dir, '..', 'README.md')
export const SECTION_START = '<!-- agents:start -->'
export const SECTION_END = '<!-- agents:end -->'
type Markers = readonly [start: string, end: string]
export const SUMMARY_MARKERS: Markers = ['<!-- agents-summary:start -->', '<!-- agents-summary:end -->']
/** The longest note that still reads as one line under the table on GitHub. */
export const SHORT_LIMIT_MAX = 120

const HEADER = ['Agent', 'Captures', 'Context', 'Search', 'Observer', 'Checked', 'Windows']
const CAPTURE_CELL: Readonly<Record<Capabilities['capture'], string>> = { full: 'yes', partial: 'tool results', none: 'no' }

function contextCell(context: Capabilities['context']): string {
  const parts = [context.sessionStart ? 'start' : null, context.prompt ? 'prompt' : null].filter((part) => part !== null)
  return parts.length === 0 ? 'no' : parts.join(', ')
}

function windowsCell(base: Capabilities, windows: Capabilities): string {
  if (isDeepStrictEqual(base, windows)) return 'same'
  const summary = capabilitySummary(windows)
  return summary === '' ? 'none' : summary
}

function noteOf(profile: AgentProfile, os: OsName): string | null {
  return profile.shortLimit?.(os) ?? profile.limit(os)
}

/** One row stands for macOS and Linux, so a profile that tells them apart has no honest row. */
function requireLinuxMatchesMacos(profile: AgentProfile): void {
  if (isDeepStrictEqual(profile.capabilities('macos'), profile.capabilities('linux')) && noteOf(profile, 'macos') === noteOf(profile, 'linux')) return
  throw new AgentTableError(`${profile.name} differs between macOS and Linux, and the table has one row for both; give it a Linux column first`)
}

const row = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`

/** The table, then its numbered notes: each distinct note once, numbered in the order the rows first use it. */
export function renderAgentTable(profiles: readonly AgentProfile[]): string {
  const notes: string[] = []
  const marked = (cell: string, note: string | null): string => {
    if (note === null) return cell
    if (!notes.includes(note)) notes.push(note)
    return `${cell} <sup>${notes.indexOf(note) + 1}</sup>`
  }
  const rows = profiles.map((profile) => {
    requireLinuxMatchesMacos(profile)
    const caps = profile.capabilities('macos')
    const note = noteOf(profile, 'macos')
    const windowsNote = noteOf(profile, 'windows')
    return row([
      marked(profile.name, note),
      CAPTURE_CELL[caps.capture],
      contextCell(caps.context),
      caps.search ? 'yes' : 'no',
      caps.observer ? 'yes' : 'no',
      profile.verification,
      // The row's own note already covers Windows when the two are the same.
      marked(windowsCell(caps, profile.capabilities('windows')), windowsNote === note ? null : windowsNote),
    ])
  })
  const table = [row(HEADER), row(HEADER.map(() => '---')), ...rows].join('\n')
  return notes.length === 0 ? table : `${table}\n\n${notes.map((note, index) => `${index + 1}. ${note}`).join('\n')}`
}

export type Recall = 'context' | 'search' | 'none'

/** How memory reaches the agent on macOS and Linux: put in its context, found by its searches, or not at all. */
export function recallOf(profile: AgentProfile): Recall {
  const { context, search } = profile.capabilities('macos')
  if (context.sessionStart || context.prompt) return 'context'
  return search ? 'search' : 'none'
}

const RECALL_HEADINGS: ReadonlyArray<readonly [Recall, string]> = [
  ['context', 'Memory arrives by itself'],
  ['search', 'Memory when it searches'],
  ['none', 'No recall yet'],
]

/** One column per way of recalling, with the agents that recall that way. */
export function renderAgentSummary(profiles: readonly AgentProfile[]): string {
  const groups = RECALL_HEADINGS.map(([recall, heading]) => ({ heading, names: profiles.filter((profile) => recallOf(profile) === recall).map((profile) => profile.name) })).filter(({ names }) => names.length > 0)
  return [row(groups.map(({ heading }) => heading)), row(groups.map(() => '---')), row(groups.map(({ names }) => names.join(', ')))].join('\n')
}

export function replaceSection(readme: string, body: string, [startMarker, endMarker]: Markers = [SECTION_START, SECTION_END]): string {
  const start = readme.indexOf(startMarker)
  const end = readme.indexOf(endMarker)
  if (start === -1 || end < start) throw new AgentTableError(`README.md needs ${startMarker} followed by ${endMarker}`)
  return `${readme.slice(0, start + startMarker.length)}\n${body}\n${readme.slice(end)}`
}

if (import.meta.main) {
  try {
    // A checkout with CRLF endings holds the same table.
    const readme = readFileSync(README_PATH, 'utf8').replaceAll('\r\n', '\n')
    const profiles = builtProfiles()
    const next = replaceSection(replaceSection(readme, renderAgentTable(profiles)), renderAgentSummary(profiles), SUMMARY_MARKERS)
    if (process.argv.includes('--check')) {
      if (next !== readme) {
        console.error('README.md agent sections are out of date; run `bun tools/gen-agent-table.ts`')
        process.exitCode = 1
      }
    } else if (next !== readme) {
      writeFileSync(README_PATH, next)
      console.log('wrote the agent sections to README.md')
    } else {
      console.log('README.md agent sections are up to date')
    }
  } catch (error: unknown) {
    if (!(error instanceof AgentTableError)) throw error
    console.error(`agent table failed: ${error.message}`)
    process.exitCode = 1
  }
}

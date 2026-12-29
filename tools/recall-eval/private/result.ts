// What a private run leaves behind: ids, marks and counts in one file, never
// a prompt, a memory, a project name or a path. The scores are worked out
// from it, and shown only once a person has checked enough of the judge's
// marks and agrees with them.

import { existsSync, readFileSync } from 'node:fs'
import { writeFileAtomic } from '../../../src/system/fs/atomic'
import { DATA_FILE_MODE } from '../../../src/resources/store/data-dir'
import { type Answer, report, scoreAnswers } from '../score'
import { oneKeyText, onlyMark } from './hand-check'
import type { Mark } from './judge'
import type { ReplayedPrompt } from './replay'
import { type Half, type LeftOut, orderOf, shuffled } from './sample'

/** What a person can mark with care in one sitting; the 200 asked for at first made them press one key. */
export const CHECKED_MEMORIES = 41
/** The judge's marks to check, over and over: 2 useful, 2 related and 1 unrelated, so the check is not mostly easy unrelated ones. */
const MIX: readonly Mark[] = ['useful', 'related', 'useful', 'related', 'unrelated']
export const AGREEMENT_NEEDED = 0.8

export interface Check {
  prompt: number
  memory: number
  /** The person's mark; absent until they made it. */
  mark?: Mark
}

export interface SavedRun {
  format: 1
  /** The backup's own checksum, so a run is never continued on another one. */
  backup: string
  seed: string
  /** The model the meaning search used. */
  meaning: string
  leftOut: LeftOut
  prompts: ReplayedPrompt[]
  judge: { id: string; model: string }
  /** The judge's marks by prompt id, in the order of its pool. */
  marks: Record<string, Mark[]>
  checks: Check[]
}

export function readRun(path: string): SavedRun | null {
  if (!existsSync(path)) return null
  const run = JSON.parse(readFileSync(path, 'utf8')) as SavedRun
  if (run.format !== 1) throw new Error(`${path} was written by another version of this tool`)
  return run
}

export const saveRun = (path: string, run: SavedRun): void => writeFileAtomic(path, `${JSON.stringify(run)}\n`, DATA_FILE_MODE)

/** Prompts with something to judge and no marks yet. */
export const waiting = (run: SavedRun): ReplayedPrompt[] => run.prompts.filter((prompt) => prompt.pool.length > 0 && run.marks[prompt.id] === undefined)

const isJudged = (run: SavedRun, prompt: ReplayedPrompt): boolean => prompt.pool.length === 0 || run.marks[prompt.id] !== undefined

function usefulOf(run: SavedRun, prompt: ReplayedPrompt): number[] {
  const marks = run.marks[prompt.id] ?? []
  return prompt.pool.filter((_, index) => marks[index] === 'useful')
}

export function answersOf(run: SavedRun, half?: Half): Answer[] {
  return run.prompts.filter((prompt) => isJudged(run, prompt) && (half === undefined || prompt.half === half)).map((prompt) => ({
    id: String(prompt.id), kind: prompt.short ? 'short' : 'longer', useful: usefulOf(run, prompt).map(String), given: prompt.given.map(String), tokens: prompt.tokens,
  }))
}

/**
 * Which memories the person marks: MIX until there are enough, each from a
 * prompt used least so far, at random by the run's seed. When a mark runs out,
 * the others fill its place. They are shown prompt by prompt in another random
 * order, which does not tell what the judge said.
 */
export function pickChecks(run: SavedRun, count: number = CHECKED_MEMORIES): Check[] {
  const judged = run.prompts.flatMap((prompt) => prompt.pool.flatMap((memory, index) => {
    const judge = run.marks[prompt.id]?.[index]
    return judge === undefined ? [] : [{ prompt: prompt.id, memory, judge }]
  }))
  const open = new Set(shuffled(judged, ({ prompt, memory }) => orderOf(run.seed, 'pick', prompt, memory)))
  const used = new Map<number, number>()
  const usesOf = ({ prompt }: Check): number => used.get(prompt) ?? 0
  const picked: Check[] = []
  while (picked.length < count && open.size > 0) {
    const wanted = [...open].filter(({ judge }) => judge === MIX[picked.length % MIX.length])
    const next = (wanted.length > 0 ? wanted : [...open]).reduce((best, entry) => (usesOf(entry) < usesOf(best) ? entry : best))
    open.delete(next)
    used.set(next.prompt, usesOf(next) + 1)
    picked.push({ prompt: next.prompt, memory: next.memory })
  }
  return shuffled([...used.keys()], (prompt) => orderOf(run.seed, 'check', prompt)).flatMap((prompt) => shuffled(picked.filter((check) => check.prompt === prompt), ({ memory }) => orderOf(run.seed, 'show', prompt, memory)))
}

/** An unfinished list from when 200 were asked for: every mark made stays, and open ones only fill up to 41. With no mark made it is picked anew. */
export function withFewerChecks(run: SavedRun): SavedRun {
  if (run.checks.length <= CHECKED_MEMORIES) return run
  const marked = run.checks.filter((check) => check.mark !== undefined).length
  if (marked === run.checks.length) return run
  let room = marked === 0 ? 0 : Math.max(0, CHECKED_MEMORIES - marked)
  return { ...run, checks: run.checks.filter((check) => check.mark !== undefined || room-- > 0) }
}

/** The mark a finished check holds and no other; null when the marks differ or some are missing. */
export function oneKeyFor(run: SavedRun): Mark | null {
  const marks = run.checks.flatMap((check) => check.mark ?? [])
  return marks.length === run.checks.length ? onlyMark(marks) : null
}

interface Tally {
  agreed: number
  of: number
}

export interface Agreement extends Tally {
  checked: number
  share: number | null
  /** Of the memories the judge called useful, how many the person did too. */
  judgeUseful: Tally
  judgeNot: Tally
}

/** On useful or not, which is all the scores read. */
export function agreement(run: SavedRun): Agreement {
  const poolOf = new Map(run.prompts.map((prompt) => [prompt.id, prompt.pool]))
  const pairs = run.checks.flatMap((check) => {
    const judged = run.marks[check.prompt]?.[poolOf.get(check.prompt)?.indexOf(check.memory) ?? -1]
    return check.mark === undefined || judged === undefined ? [] : [{ judge: judged === 'useful', person: check.mark === 'useful' }]
  })
  const tally = (some: typeof pairs): Tally => ({ agreed: some.filter((pair) => pair.judge === pair.person).length, of: some.length })
  const all = tally(pairs)
  return { ...all, checked: pairs.length, of: run.checks.length, share: pairs.length === 0 ? null : all.agreed / pairs.length, judgeUseful: tally(pairs.filter((pair) => pair.judge)), judgeNot: tally(pairs.filter((pair) => !pair.judge)) }
}

const day = (at: number): string => new Date(at).toISOString().slice(0, 10)

function about(run: SavedRun): string[] {
  const agents = new Map<string, number>()
  for (const prompt of run.prompts) agents.set(prompt.agent, (agents.get(prompt.agent) ?? 0) + 1)
  const times = run.prompts.map((prompt) => prompt.at)
  const { secret, empty, nothingStored } = run.leftOut
  const secretGiven = run.prompts.reduce((sum, prompt) => sum + prompt.secretGiven, 0)
  return [
    `${run.prompts.length} real prompts from ${day(Math.min(...times))} to ${day(Math.max(...times))}: ${[...agents].sort((a, b) => b[1] - a[1]).map(([agent, count]) => `${agent} ${count}`).join(', ')}`,
    `passed over while picking: ${secret} that may hold a secret, ${empty} with nothing to search on, ${nothingStored} asked before there was memory to give`,
    `lines given that may hold a secret, not judged: ${secretGiven}`,
    `not judged: ${run.prompts.filter((prompt) => !isJudged(run, prompt)).length} prompts. Judge: ${run.judge.model}, instructions ${run.judge.id}. Meaning search: ${run.meaning}`,
  ]
}

function linesBySource(run: SavedRun): string[] {
  const count = (pick: (prompt: ReplayedPrompt) => number[]): string => {
    const judged = run.prompts.filter((prompt) => isJudged(run, prompt))
    const lines = judged.flatMap((prompt) => {
      const useful = new Set(usefulOf(run, prompt))
      return pick(prompt).map((id) => useful.has(id))
    })
    return `${lines.filter(Boolean).length} of ${lines.length}`
  }
  return [
    'useful lines by where they came from:',
    `  matched to the prompt: ${count((prompt) => prompt.given.filter((id) => !prompt.fresh.includes(id)))}`,
    `  new since the session started: ${count((prompt) => prompt.fresh)}`,
  ]
}

export interface PrivateReport {
  /** The scores may be used. */
  ready: boolean
  text: string
}

export function privateReport(run: SavedRun): PrivateReport {
  const agreed = agreement(run)
  const tally = ({ agreed: hits, of }: Tally): string => `${hits} of ${of}`
  const check = agreed.share === null ? 'hand check: not started'
    : `hand check: you agreed on ${agreed.agreed} of ${agreed.checked} (${(agreed.share * 100).toFixed(0)}%); of those the judge called useful ${tally(agreed.judgeUseful)}, of the others ${tally(agreed.judgeNot)}`
  const head = [...about(run), check]
  if (agreed.of === 0 || agreed.checked < agreed.of) return { ready: false, text: [...head, `The scores are shown when the hand check is done (${agreed.checked} of ${agreed.of} marked).`].join('\n') }
  const only = oneKeyFor(run)
  if (only !== null) return { ready: false, text: [...head, `${oneKeyText(only, agreed.of)} The scores are not shown. Run the same command again to mark them again.`].join('\n') }
  if (agreed.share! < AGREEMENT_NEEDED) return { ready: false, text: [...head, `Below ${AGREEMENT_NEEDED * 100}%, so the scores are not shown: the judge's instructions need fixing first.`].join('\n') }
  const halves = (['tuning', 'held back'] as const).flatMap((half) => ['', `${half} half: ${report(scoreAnswers(answersOf(run, half)))}`])
  return { ready: true, text: [...head, '', report(scoreAnswers(answersOf(run))), ...linesBySource(run), ...halves].join('\n') }
}

// The three recall scores, as plain arithmetic over what each prompt was
// given and what would have helped it. Useful share: of the lines given, how
// many help. Found share: of the memories that help, how many were given.
// Quiet share: of the prompts nothing helps, how many were given nothing. One
// alone can be gamed (giving nothing is perfectly quiet), so they are always
// read, stored and compared together.

/** One prompt's result: refs of memories, and the tokens the block cost. */
export interface Answer {
  id: string
  kind: string
  useful: readonly string[]
  given: readonly string[]
  tokens: number
}

export interface Count {
  hits: number
  of: number
}

export interface Share extends Count {
  /** Null when there was nothing to count. */
  share: number | null
  /** The 95% range. */
  low: number | null
  high: number | null
}

export type ShareName = 'useful' | 'found' | 'quiet'
type Counts = Record<ShareName, Count>

export interface Scores extends Record<ShareName, Share> {
  tokensPerUsefulLine: number | null
  prompts: number
  byKind: Record<string, Counts>
}

export interface StoredScores extends Counts {
  /** Which memories, prompts and labels the scores are of (dataset.ts setId). */
  set: string
}

const SHARES: readonly ShareName[] = ['useful', 'found', 'quiet']
const Z_95 = 1.96

const clamp = (value: number): number => Math.min(1, Math.max(0, value))
const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0)

/** One count per prompt for each share: a prompt adds nothing to a share it says nothing about. */
function countsOf(answer: Answer): Counts {
  const useful = new Set(answer.useful)
  const given = new Set(answer.given)
  const hits = [...given].filter((ref) => useful.has(ref)).length
  return {
    useful: { hits, of: given.size },
    found: { hits, of: useful.size },
    quiet: useful.size > 0 ? { hits: 0, of: 0 } : { hits: given.size === 0 ? 1 : 0, of: 1 },
  }
}

const total = (counts: readonly Count[]): Count => ({ hits: sum(counts.map((count) => count.hits)), of: sum(counts.map((count) => count.of)) })

/** Wilson's interval: each prompt is one independent yes or no. */
function wilson({ hits, of }: Count): { low: number; high: number } {
  const share = hits / of
  const z2 = Z_95 ** 2
  const middle = (share + z2 / (2 * of)) / (1 + z2 / of)
  const half = (Z_95 / (1 + z2 / of)) * Math.sqrt((share * (1 - share)) / of + z2 / (4 * of ** 2))
  return { low: clamp(middle - half), high: clamp(middle + half) }
}

/**
 * The interval of a ratio over prompts. Lines given for one prompt are right
 * or wrong together, so counting each as independent would make the range too
 * narrow; the spread is taken between prompts instead.
 */
function clustered(counts: readonly Count[], { hits, of }: Count): { low: number; high: number } {
  const seen = counts.filter((count) => count.of > 0)
  if (seen.length < 2) return { low: 0, high: 1 }
  const share = hits / of
  const spread = sum(seen.map((count) => (count.hits - share * count.of) ** 2))
  const half = Z_95 * Math.sqrt((seen.length / (seen.length - 1)) * spread) / of
  return { low: clamp(share - half), high: clamp(share + half) }
}

function shareOf(name: ShareName, counts: readonly Count[]): Share {
  const all = total(counts)
  if (all.of === 0) return { ...all, share: null, low: null, high: null }
  return { ...all, share: all.hits / all.of, ...(name === 'quiet' ? wilson(all) : clustered(counts, all)) }
}

export function scoreAnswers(answers: readonly Answer[]): Scores {
  const counted = answers.map((answer) => ({ kind: answer.kind, counts: countsOf(answer) }))
  const share = (name: ShareName): Share => shareOf(name, counted.map((entry) => entry.counts[name]))
  const useful = share('useful')
  const kinds = [...new Set(counted.map((entry) => entry.kind))]
  const kindTotal = (kind: string, name: ShareName): Count => total(counted.filter((entry) => entry.kind === kind).map((entry) => entry.counts[name]))
  return {
    useful,
    found: share('found'),
    quiet: share('quiet'),
    tokensPerUsefulLine: useful.hits === 0 ? null : Math.round(sum(answers.map((answer) => answer.tokens)) / useful.hits),
    prompts: answers.length,
    byKind: Object.fromEntries(kinds.map((kind) => [kind, { useful: kindTotal(kind, 'useful'), found: kindTotal(kind, 'found'), quiet: kindTotal(kind, 'quiet') }])),
  }
}

export function storedScores(scores: Scores, set: string): StoredScores {
  const count = ({ hits, of }: Count): Count => ({ hits, of })
  return { set, useful: count(scores.useful), found: count(scores.found), quiet: count(scores.quiet) }
}

const percent = (share: number): string => `${(share * 100).toFixed(1)}%`
const shown = ({ hits, of }: Count): string => (of === 0 ? 'none given' : `${percent(hits / of)} (${hits} of ${of})`)

export interface Comparison {
  ok: boolean
  /** Some share differs, up or down. */
  changed: boolean
  lines: string[]
}

/** Any share lower than the stored one fails. Nothing given at all counts as a useful share of 0. */
export function compareScores(stored: StoredScores, now: StoredScores): Comparison {
  if (stored.set !== now.set) {
    return { ok: false, changed: true, lines: ['the memories, prompts or labels changed since the scores were stored; run with --write and commit the new scores'] }
  }
  const valueOf = ({ hits, of }: Count): number => (of === 0 ? 0 : hits / of)
  const moves = SHARES.map((name) => ({ name, delta: valueOf(now[name]) - valueOf(stored[name]) })).filter((move) => move.delta !== 0)
  return {
    ok: moves.every((move) => move.delta > 0),
    changed: moves.length > 0,
    lines: moves.map(({ name, delta }) => `${name} share ${delta < 0 ? 'fell' : 'rose'} from ${shown(stored[name])} to ${shown(now[name])}`),
  }
}

export function report(scores: Scores): string {
  const row = (name: ShareName): string => {
    const share = scores[name]
    const range = share.low === null || share.high === null ? '' : `, 95% range ${percent(share.low)} to ${percent(share.high)}`
    return `${`${name} share`.padEnd(14)}${shown(share)}${range}`
  }
  const kinds = Object.entries(scores.byKind).map(([kind, counts]) => {
    const parts = SHARES.filter((name) => counts[name].of > 0).map((name) => `${name} ${counts[name].hits}/${counts[name].of}`)
    return `  ${kind.padEnd(16)}${parts.join(', ')}`
  })
  return [`${scores.prompts} prompts`, ...SHARES.map(row), `tokens per useful line: ${scores.tokensPerUsefulLine ?? 'none useful'}`, 'by kind of prompt:', ...kinds].join('\n')
}

// `kinfold remember <text>`, `kinfold correct <id> <text> | --undo <id>` and
// `kinfold pin|unpin <id>`: your say over memory. A thin client of the daemon's
// /data/memories routes (src/controllers/daemon/user-memory-routes.ts).

import type { Parsed } from '../../resources/context/types'
import { parseMemoryText } from '../../resources/data-control/user-memory'
import { type DataCliEnv, daemonCall } from '../data-control/cli'
import type { PinAnswer, RememberAnswer, UnpinAnswer } from '../daemon/user-memory-routes'

export type MemoryArgs =
  | { command: 'remember'; text: string; project: string | null }
  | { command: 'correct'; id: number; text: string }
  | { command: 'undo'; id: number }
  | { command: 'pin' | 'unpin'; id: number }

export type MemoryCliEnv = Pick<DataCliEnv, 'dataDir' | 'fetch' | 'out'> & { cwd: string }

const REMEMBER_USAGE = 'usage: kinfold remember "<text>" [--project <key>]'
const CORRECT_USAGE = 'usage: kinfold correct <id> "<what is true>" | --undo <id>'
const EXIT_OK = 0
const EXIT_FAILED = 1

/** `12` or `#12`, as the lists show it. */
function memoryId(value: string | undefined): number | null {
  const id = /^#?\d{1,15}$/.test(value ?? '') ? Number(value!.replace('#', '')) : 0
  return id > 0 ? id : null
}

function textOf(words: readonly string[], usage: string): Parsed<string> {
  if (words.length === 0 || words.some((word) => word.startsWith('--'))) return { ok: false, error: usage }
  const text = parseMemoryText(words.join(' '))
  return text.ok ? text : { ok: false, error: `${text.error}\n${usage}` }
}

function rememberArgs(rest: readonly string[]): Parsed<MemoryArgs> {
  const at = rest.findIndex((arg) => arg === '--project' || arg.startsWith('--project='))
  const joined = at >= 0 && rest[at] !== '--project'
  const project = at < 0 ? null : joined ? rest[at]!.slice('--project='.length) : rest[at + 1]
  if (project === undefined || project === '') return { ok: false, error: REMEMBER_USAGE }
  const words = at < 0 ? rest : [...rest.slice(0, at), ...rest.slice(at + (joined ? 1 : 2))]
  const text = textOf(words, REMEMBER_USAGE)
  return text.ok ? { ok: true, value: { command: 'remember', text: text.value, project } } : text
}

function correctArgs(rest: readonly string[]): Parsed<MemoryArgs> {
  const undo = rest[0] === '--undo'
  const id = memoryId(rest[undo ? 1 : 0])
  if (id === null || (undo && rest.length !== 2)) return { ok: false, error: CORRECT_USAGE }
  if (undo) return { ok: true, value: { command: 'undo', id } }
  const text = textOf(rest.slice(1), CORRECT_USAGE)
  return text.ok ? { ok: true, value: { command: 'correct', id, text: text.value } } : text
}

function pinArgs(command: 'pin' | 'unpin', rest: readonly string[]): Parsed<MemoryArgs> {
  const id = memoryId(rest[0])
  return id === null || rest.length !== 1 ? { ok: false, error: `usage: kinfold ${command} <id>` } : { ok: true, value: { command, id } }
}

/** Null when argv is none of them. */
export function parseMemoryArgs(argv: readonly string[]): Parsed<MemoryArgs> | null {
  if (argv[0] === 'remember') return rememberArgs(argv.slice(1))
  if (argv[0] === 'pin' || argv[0] === 'unpin') return pinArgs(argv[0], argv.slice(1))
  return argv[0] === 'correct' ? correctArgs(argv.slice(1)) : null
}

const hiddenLines = (hidden: number): string[] =>
  (hidden === 0 ? [] : [hidden === 1 ? '1 secret in the text was hidden before it was saved' : `${hidden} secrets in the text were hidden before it was saved`])

function requestFor(env: MemoryCliEnv, args: MemoryArgs): { path: string; body: unknown } {
  if (args.command === 'remember') return { path: '/data/memories', body: { text: args.text, ...(args.project === null ? { cwd: env.cwd } : { project: args.project }) } }
  if (args.command === 'correct') return { path: `/data/memories/${args.id}/correct`, body: { text: args.text } }
  return { path: `/data/memories/${args.id}/${args.command}`, body: {} }
}

const pinsUsed = (answer: PinAnswer): string => `${answer.pinned} of ${answer.limit} pins used in ${answer.projectName}`

function answerLines(args: MemoryArgs, body: unknown): string[] {
  if (args.command === 'remember') {
    const saved = body as RememberAnswer
    return [`${saved.already ? 'already remembered' : 'remembered'} as #${saved.id} in ${saved.projectName}`, ...hiddenLines(saved.hidden)]
  }
  if (args.command === 'correct') {
    const done = body as { id: number; replaced: number; hidden: number }
    return [`#${done.id} now replaces #${done.replaced}; take it back with: kinfold correct --undo ${done.id}`, ...hiddenLines(done.hidden)]
  }
  if (args.command === 'pin') {
    const pin = body as PinAnswer
    return [pin.changed ? `pinned #${pin.id}; agents in ${pin.projectName} are given it first in every session (${pin.pinned} of ${pin.limit} pins used)` : `#${pin.id} is already pinned (${pinsUsed(pin)})`]
  }
  if (args.command === 'unpin') {
    const unpin = body as UnpinAnswer
    if (!unpin.changed) return [`#${unpin.id} is not pinned`]
    return [`unpinned #${unpin.id} (${pinsUsed(unpin)})`, ...(unpin.replacedBy === null ? [] : [`an agent had replaced it with #${unpin.replacedBy} meanwhile, so agents are given #${unpin.replacedBy} now`])]
  }
  const undone = body as { removed: number; restored: number }
  return [`removed #${undone.removed}; agents are given #${undone.restored} again`]
}

export async function runMemoryCommand(env: MemoryCliEnv, args: MemoryArgs): Promise<number> {
  const { path, body } = requestFor(env, args)
  const answer = await daemonCall(env, 'POST', path, body)
  if (!answer.ok) {
    env.out(`kinfold ${args.command === 'undo' ? 'correct' : args.command}: ${answer.error}`)
    return EXIT_FAILED
  }
  for (const line of answerLines(args, answer.body)) env.out(line)
  return EXIT_OK
}

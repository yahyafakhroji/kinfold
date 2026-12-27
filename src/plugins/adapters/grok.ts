// Grok CLI (the `grok` terminal program) hook payload -> NormalizedEvent.
// Built from its hooks guide (docs.grok.com, user guide "Hooks") and its public
// source (crates/codegen/xai-grok-hooks/src/event.rs), read 2026-12-27:
//   keys are camelCase (hookEventName, sessionId, promptId, toolInput,
//     lastAssistantMessage), with snake_case copies of some of them in Claude
//     Code's shape; promptId and lastAssistantMessage have no copy;
//   a tool result is the tool's own tagged object ({ type: "Bash", ... }), in
//     which shell and grep output is a list of byte values, and one over
//     128 KB arrives as its JSON cut off part-way, in a string;
//   a subagent runs in a session of its own and marks its events subagentType.
// The snake_case copies go through the Claude-style parser.

import type { EventKind, NormalizedEvent, ToolCall } from '../../system/contract/event'
import { isRecord } from '../../system/contract/event'
import { normalizeClaudeStyle } from './families/claude-style-parse'
import type { AdapterContext } from './context'

type Fields = Readonly<Record<string, unknown>>

export const GROK_HOST = 'grok'

const GROK_KINDS = {
  SessionStart: 'session_start',
  UserPromptSubmit: 'user_prompt',
  PostToolUse: 'tool_result',
  PostToolUseFailure: 'tool_result',
  // One of the three ends each turn: finished, stopped by an API error, or cancelled.
  Stop: 'turn_end',
  StopFailure: 'turn_end',
  StopCancelled: 'turn_end',
  SessionEnd: 'session_end',
} as const satisfies Readonly<Record<string, EventKind>>

/** The events install registers. */
export const GROK_EVENTS: readonly string[] = Object.keys(GROK_KINDS)

const parse = normalizeClaudeStyle(GROK_KINDS, GROK_HOST)

/** Grok also runs Claude Code's hooks; its payload carries these two keys, which Claude Code's never does. */
export function isGrokPayload(payload: unknown): boolean {
  return isRecord(payload) && typeof payload.hookEventName === 'string' && typeof payload.workspaceRoot === 'string'
}

const BYTE_KEYS: ReadonlySet<string> = new Set(['output', 'stdout', 'stderr', 'output_delta'])
/** In a cut-off JSON string: a list of bytes under one of those keys, or an escape. */
const CUT_BYTES_OR_ESCAPE = /"(output|stdout|stderr|output_delta)":\[([\d,]*)\]?|\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g
const ESCAPES: Readonly<Record<string, string>> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }
/** Inside a string value the quotes are escaped, so this finds the call's own keys only. */
const CUT_PATH = /"(?:file_path|target_file|filePath|path)":"((?:[^"\\]|\\.)*)"/
/** Where Grok's results keep the text the model reads. */
const TEXT_KEYS = ['output_for_prompt', 'tool_output_for_prompt', 'content', 'text'] as const

const isByte = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 255
const decode = (bytes: readonly number[]): string => new TextDecoder().decode(Uint8Array.from(bytes))

/** Bytes as numbers can't be read or checked for secrets, so they become text before anything is stored. */
function withText(result: Fields): Fields {
  return Object.fromEntries(Object.entries(result).map(([key, value]) =>
    [key, BYTE_KEYS.has(key) && Array.isArray(value) && value.every(isByte) ? decode(value) : value]))
}

/**
 * Plain text, not JSON: with a line break left as the two characters `\n`, a
 * secret at the start of a line reads as part of a longer word and the secret
 * rules miss it.
 */
function cutText(text: string): string {
  return text.replace(CUT_BYTES_OR_ESCAPE, (_match, key?: string, bytes?: string, hex?: string, escape?: string) => {
    if (key !== undefined) return `"${key}":"${decode((bytes ?? '').split(',').filter((byte) => byte !== '').map(Number).filter(isByte))}"`
    if (hex !== undefined) return String.fromCharCode(parseInt(hex, 16))
    return ESCAPES[escape ?? ''] ?? escape ?? ''
  })
}

/** The result's text: under a known key, or inside the one variant beside its tag; undefined when it has none. */
function textOf(result: unknown): string | undefined {
  if (typeof result === 'string') return result
  if (!isRecord(result)) return undefined
  for (const key of TEXT_KEYS) {
    const text = result[key]
    if (typeof text === 'string') return text
  }
  if (isRecord(result.output)) return textOf(result.output)
  const variants = Object.entries(result).filter(([key]) => key !== 'type')
  return variants.length === 1 ? textOf(variants[0]?.[1]) : undefined
}

function resultOf(result: unknown): unknown {
  if (typeof result === 'string') return cutText(result)
  return textOf(result) ?? (isRecord(result) ? withText(result) : result)
}

const CUT_WITHOUT_PATH = 'left out: Grok cut this call short, and the file it names could not be read'

/**
 * The call's input under the names the sensitive-file rules look at: read_file
 * names its file `target_file`, and an MCP call holds its arguments one level
 * down. Null for an input cut off before any path: the file may be a sensitive
 * one, so nothing of that call can be kept.
 */
function inputOf(input: unknown): unknown {
  if (typeof input === 'string') {
    const path = CUT_PATH.exec(input)?.[1]
    return path === undefined ? null : { file_path: cutText(path), cut_input: cutText(input) }
  }
  if (!isRecord(input)) return input ?? {}
  const args = typeof input.tool_name === 'string' && isRecord(input.tool_input) ? input.tool_input : input
  if (typeof args.target_file !== 'string') return args
  const { target_file, ...rest } = args
  return { file_path: target_file, ...rest }
}

/** Input and result as the parser reads them. */
function toolFields(payload: Fields): Fields {
  if (payload.tool_name === undefined) return {}
  const input = inputOf(payload.tool_input)
  if (input === null) return { tool_input: { note: CUT_WITHOUT_PATH }, ...(payload.tool_response !== undefined ? { tool_response: CUT_WITHOUT_PATH } : {}) }
  return { tool_input: input, ...(payload.tool_response !== undefined ? { tool_response: resultOf(payload.tool_response) } : {}) }
}

/** A shell call that ran lands in PostToolUse whatever its exit code was. A cut-off result has lost the code, so it carries none. */
function withExitCode(tool: ToolCall, result: unknown): ToolCall {
  if (!isRecord(result) || result.type !== 'Bash' || !Number.isInteger(result.exit_code)) return tool
  const exitCode = result.exit_code as number
  return { ...tool, exitCode, ...(exitCode === 0 ? {} : { isError: true }) }
}

export function normalizeGrok(payload: unknown, context: AdapterContext): NormalizedEvent | null {
  if (!isRecord(payload) || payload.subagentType !== undefined) return null
  const event = parse({
    ...payload,
    prompt_id: payload.promptId,
    last_assistant_message: payload.lastAssistantMessage,
    ...toolFields(payload),
  }, context)
  return event?.tool === undefined ? event : { ...event, tool: withExitCode(event.tool, payload.tool_response) }
}

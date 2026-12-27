import { expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { prepareForSpool } from '../../../resources/capture/prepare'
import { type EventKind, type NormalizedEvent, validateEvent } from '../../../system/contract/event'
import { GROK_EVENTS, isGrokPayload, normalizeGrok } from '../../adapters/grok'

const DIR = join(import.meta.dir, '../../../../test/fixtures/grok')
const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(DIR, `docs-constructed-${name}.json`), 'utf8'))
let counter = 0
const context = { now: () => 1_792_841_878_000, newId: () => `01JB${String(++counter).padStart(22, '0')}` }

function normalized(raw: Record<string, unknown>): NormalizedEvent {
  const event = normalizeGrok(raw, context)
  if (event === null) throw new Error('not captured')
  return event
}

/** A tool payload with another result, under both of its names. */
const withResult = (raw: Record<string, unknown>, result: unknown): Record<string, unknown> => ({ ...raw, toolResult: result, tool_response: result })

test('every Grok fixture normalizes to the right kind', () => {
  const expected: Record<string, EventKind | null> = {
    'session-start': 'session_start',
    'user-prompt-submit': 'user_prompt',
    'post-tool-use': 'tool_result',
    'post-tool-use-read': 'tool_result',
    'post-tool-use-grep': 'tool_result',
    'post-tool-use-failure': 'tool_result',
    stop: 'turn_end',
    'stop-cancelled': 'turn_end',
    'stop-failure': 'turn_end',
    'session-end': 'session_end',
    'subagent-prompt': null,
  }
  expect(readdirSync(DIR).sort()).toEqual(Object.keys(expected).map((name) => `docs-constructed-${name}.json`).sort())
  for (const [name, kind] of Object.entries(expected)) {
    const event = normalizeGrok(fixture(name), context)
    if (kind === null) {
      expect(event).toBeNull()
      continue
    }
    expect(event).toMatchObject({ kind, host: 'grok', hostSessionId: '0199f0aa-1111-7222-8333-444455556666', cwd: '/path/to/project' })
    expect(validateEvent(event).ok).toBe(true)
  }
  expect([...GROK_EVENTS]).toEqual(['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'StopFailure', 'StopCancelled', 'SessionEnd'])
})

test('the prompt id and the reply are read from the camelCase keys, which have no snake_case copy', () => {
  expect(normalized(fixture('user-prompt-submit'))).toMatchObject({ promptText: 'Add a test for the parser', hostPromptId: 'prompt-1' })
  expect(normalized(fixture('stop'))).toMatchObject({ assistantText: 'Added the test.', hostPromptId: 'prompt-1' })
  expect(normalized(fixture('stop-cancelled')).assistantText).toBe('Half of the')
})

test('a shell call keeps its text and exit code, and a non-zero exit is an error', () => {
  const raw = fixture('post-tool-use')
  expect(normalized(raw).tool).toEqual({ name: 'run_terminal_command', input: { command: 'bun test' }, output: '12 pass', exitCode: 0 })
  const failed = { ...(raw.toolResult as Record<string, unknown>), output_for_prompt: '1 fail', exit_code: 1 }
  expect(normalized(withResult(raw, failed)).tool).toMatchObject({ output: '1 fail', exitCode: 1, isError: true })
  expect(normalized(withResult(raw, { ...failed, output_for_prompt: '', exit_code: 0 })).tool?.output).toBe('')
})

test('output Grok sends as a list of byte values is stored as the text it spells', () => {
  expect(normalized(fixture('post-tool-use-grep')).tool?.output).toBe('src/parser.ts:1:x — here')
  // A result over Grok's size limit arrives as a cut-off JSON string, bytes included.
  const cut = `{"type":"Bash","output":[${[...new TextEncoder().encode('token here')].join(',')},49 [truncated]`
  const output = normalized(withResult(fixture('post-tool-use'), cut)).tool?.output ?? ''
  expect(output).toContain('token here')
  expect(output).not.toContain('116,111')
})

test('a secret in byte output is redacted like any other text', () => {
  const secret = `ghp_${'aB3dE6gH9j'.repeat(4).slice(0, 36)}`
  const stdout = [...new TextEncoder().encode(`GITHUB=${secret}`)]
  const whole = withResult(fixture('post-tool-use-grep'), { type: 'GrepSearch', stdout, stderr: [], exit_code: 0, match_count: 1 })
  const cut = withResult(fixture('post-tool-use-grep'), `{"type":"GrepSearch","stdout":[${stdout.join(',')}],"stderr":[ [truncated]`)
  for (const raw of [whole, cut]) {
    const stored = JSON.stringify(prepareForSpool(normalized(raw), { hmacKey: 'test' }))
    expect(stored).not.toContain(secret)
    expect(stored).not.toContain(stdout.slice(0, 12).join(','))
  }
})

test('a secret at the start of a line is redacted in a result Grok cut off', () => {
  const secret = `ghp_${'aB3dE6gH9j'.repeat(4).slice(0, 36)}`
  const bytes = [...new TextEncoder().encode(`ok\n${secret}\n`)].join(',')
  for (const cut of [`{"type":"Bash","output":[${bytes}],"output_for_prompt":"" [truncated]`, `{"output_for_prompt":"ok\\n${secret}\\n [truncated]`]) {
    const event = normalized(withResult(fixture('post-tool-use'), cut))
    expect(event.tool?.output).toContain(`ok\n${secret}`)
    expect(JSON.stringify(prepareForSpool(event, { hmacKey: 'test' }))).not.toContain(secret)
  }
})

/** The read_file payload with another input, under both of its names. */
const withInput = (input: unknown): Record<string, unknown> => ({ ...fixture('post-tool-use-read'), toolInput: input, tool_input: input })
const PIN = 'PIN=4821'

test("an MCP call's own arguments are read, so its sensitive paths are seen", () => {
  const raw = withResult(withInput({ tool_name: 'fs__read', tool_input: { path: '/p/.env' } }), { type: 'MCP', output: { OkayOutput: PIN } })
  const event = normalized(raw)
  expect(event.tool?.input).toEqual({ path: '/p/.env' })
  expect(JSON.stringify(prepareForSpool(event, { hmacKey: 'test' }))).not.toContain(PIN)
})

test('an input Grok cut off still counts for its path, and is dropped when no path can be read', () => {
  const cut = (text: string): Record<string, unknown> => withResult(withInput(text), { type: 'SearchReplace', EditsApplied: { tool_output_for_prompt: PIN } })
  const sensitive = prepareForSpool(normalized(cut(`{"file_path":"/p/.env","new_string":"${PIN} [truncated]`)), { hmacKey: 'test' })
  expect(sensitive.tool?.withheld).toBe('sensitive_path')
  expect(JSON.stringify(sensitive)).not.toContain(PIN)
  expect(normalized(cut('{"file_path":"/p/a.ts","new_string":"one\\ntwo [truncated]')).tool?.input).toEqual({ file_path: '/p/a.ts', cut_input: '{"file_path":"/p/a.ts","new_string":"one\ntwo [truncated]' })
  // A path written inside the edited text is not the call's own.
  const unknown = normalized(cut(`{"new_string":"{\\"file_path\\":\\"/p/a.ts\\"} ${PIN} [truncated]`)).tool
  expect(JSON.stringify(unknown)).not.toContain(PIN)
})

test("read_file's target_file becomes file_path, so a sensitive file's contents are withheld", () => {
  const raw = fixture('post-tool-use-read')
  expect(normalized(raw).tool).toEqual({ name: 'read_file', input: { file_path: '/path/to/project/src/parser.ts' }, output: '1→export const x = 1' })
  const env = { ...raw, toolInput: { target_file: '/path/to/project/.env' }, tool_input: { target_file: '/path/to/project/.env' } }
  const stored = prepareForSpool(normalized(env), { hmacKey: 'test' })
  expect(stored.tool?.withheld).toBe('sensitive_path')
  expect(JSON.stringify(stored)).not.toContain('export const x')
})

test('MCP, edit and unknown results come out as their text, or as JSON when they have none', () => {
  const raw = fixture('post-tool-use')
  const output = (result: unknown): string | undefined => normalized(withResult(raw, result)).tool?.output
  expect(output({ type: 'MCP', tool_name: 'get', server_name: 'linear', output: { OkayOutput: 'Issue A-1' } })).toBe('Issue A-1')
  expect(output({ type: 'SearchReplace', EditsApplied: { old_string: 'a', new_string: 'b', tool_output_for_prompt: 'The file was updated.' } })).toBe('The file was updated.')
  expect(output({ type: 'ReadFile', FileNotFound: 'no such file' })).toBe('no such file')
  expect(output({ type: 'Text', text: 'plain' })).toBe('plain')
  expect(output({ type: 'Todo', a: 1, b: 2 })).toBe('{"type":"Todo","a":1,"b":2}')
  expect(output(null)).toBe('')
})

test("a subagent's events are left out: they come under a session id of their own, and its prompt is not the user's", () => {
  for (const name of ['user-prompt-submit', 'post-tool-use', 'post-tool-use-failure', 'stop-failure', 'session-end']) {
    expect(normalizeGrok({ ...fixture(name), subagentType: 'explore' }, context)).toBeNull()
  }
})

test('a Grok payload is told apart from Claude Code by its own keys', () => {
  expect(isGrokPayload(fixture('stop'))).toBe(true)
  expect(isGrokPayload({ hook_event_name: 'Stop', session_id: 's', cwd: '/w', transcript_path: '/t' })).toBe(false)
  expect(isGrokPayload(null)).toBe(false)
})

test('a minimal or garbage payload gives null and never throws', () => {
  const start = fixture('session-start')
  for (const payload of [null, 'x', [], {}, { hook_event_name: 'Stop' }, { ...start, session_id: '' }, { ...start, cwd: 'relative' }]) {
    expect(normalizeGrok(payload, context)).toBeNull()
  }
})

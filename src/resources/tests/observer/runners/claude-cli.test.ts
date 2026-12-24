import { afterEach, beforeEach, expect, test } from 'bun:test'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { type TempStore, openTempStore } from '../test-support'
import { ObserverError, type ObserverPrompt } from '../../../observer/types'
import { type SpawnFn, type SpawnRequest, createClaudeCliRunner } from '../../../observer/runners/claude-cli'
import { posixOnly } from '../../../../../test/platform-guards'

let temp: TempStore
beforeEach(() => {
  temp = openTempStore('sam-cli-')
})
afterEach(() => temp.cleanup())

const PROMPT: ObserverPrompt = { system: 'SYSTEM RULES', user: 'EVENTS', eventIds: ['01JA'] }
const PARENT_ENV = {
  PATH: '/usr/bin:/bin',
  HOME: '/Users/dev',
  USER: 'dev',
  TMPDIR: '/tmp/x',
  ANTHROPIC_API_KEY: 'sk-ant-should-not-pass',
  OPENROUTER_API_KEY: 'sk-or-should-not-pass',
  KINFOLD_DATA_DIR: '/elsewhere',
}

/** What claude 2.1.354 prints with --output-format stream-json: one event per line, the loaded tools in the first. */
const INIT = { type: 'system', subtype: 'init', tools: [] as string[], mcp_servers: [], model: 'claude-haiku-5-5', claude_code_version: '2.1.354' }
const ANSWER = { type: 'assistant', message: { content: [{ type: 'text', text: '{"observations":[],"summary":null}' }] } }
const RESULT = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: '{"observations":[],"summary":null}',
  usage: { input_tokens: 12, output_tokens: 34 },
  modelUsage: { 'claude-haiku-5-5': { inputTokens: 12 } },
}
const stream = (...events: readonly unknown[]): string => `${events.map((event) => JSON.stringify(event)).join('\n')}\n`
const CLI_RESULT = stream(INIT, ANSWER, RESULT)

function capture(result: { exitCode?: number; stdout?: string; timedOut?: boolean; stderr?: string } = {}): { spawn: SpawnFn; requests: SpawnRequest[] } {
  const requests: SpawnRequest[] = []
  const spawn: SpawnFn = async (request) => {
    requests.push(request)
    return { exitCode: result.exitCode ?? 0, stdout: result.stdout ?? CLI_RESULT, timedOut: result.timedOut ?? false, ...(result.stderr === undefined ? {} : { stderr: result.stderr }) }
  }
  return { spawn, requests }
}

function runner(spawn: SpawnFn, which: (command: string) => string | null = () => '/opt/bin/claude') {
  return createClaudeCliRunner({ dataDir: temp.dataDir, model: 'haiku', spawn, which, parentEnv: PARENT_ENV })
}

test('spawns claude in print mode with haiku, no tools, no settings, no MCP and no saved session', async () => {
  const { spawn, requests } = capture()
  await runner(spawn).run(PROMPT)
  expect(requests[0]!.cmd).toEqual([
    '/opt/bin/claude', '--print', '--model', 'haiku', '--output-format', 'stream-json', '--verbose', '--tools', '', '--setting-sources', '',
    '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands', '--system-prompt', 'SYSTEM RULES',
  ])
  expect(requests[0]!.stdin).toBe('EVENTS')
})

test('the child gets a minimal env with KINFOLD_OBSERVER=1 (and SAM_OBSERVER=1 for old hook code) and no API keys', async () => {
  const { spawn, requests } = capture()
  await runner(spawn).run(PROMPT)
  expect(requests[0]!.env).toEqual({ PATH: '/usr/bin:/bin', HOME: '/Users/dev', USER: 'dev', TMPDIR: '/tmp/x', KINFOLD_OBSERVER: '1', SAM_OBSERVER: '1' })
})

posixOnly('file modes')('the child runs in <dataDir>/observer, created 0700, never a project folder', async () => {
  const { spawn, requests } = capture()
  await runner(spawn).run(PROMPT)
  expect(requests[0]!.cwd).toBe(join(temp.dataDir, 'observer'))
  expect(statSync(requests[0]!.cwd).mode & 0o777).toBe(0o700)
})

test('the result text, the answering model and token usage come back', async () => {
  const { spawn } = capture()
  expect(await runner(spawn).run(PROMPT)).toEqual({
    text: '{"observations":[],"summary":null}',
    model: 'claude-haiku-5-5',
    usage: { inputTokens: 12, outputTokens: 34 },
  })
})

async function failure(run: Promise<unknown>): Promise<string> {
  try {
    await run
  } catch (error: unknown) {
    if (error instanceof ObserverError) return error.message
    throw error
  }
  throw new Error('expected a failure')
}

test('no claude on PATH is cli_missing and nothing is spawned', async () => {
  const { spawn, requests } = capture()
  expect(await failure(runner(spawn, () => null).run(PROMPT))).toStartWith('cli_missing')
  expect(requests).toEqual([])
})

test('a spawn ENOENT is cli_missing', async () => {
  const spawn: SpawnFn = async () => {
    throw Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' })
  }
  expect(await failure(runner(spawn).run(PROMPT))).toStartWith('cli_missing')
})

test.each([
  [{ exitCode: 1 }, 'exit_nonzero: claude exited 1'],
  [{ timedOut: true, exitCode: 143 }, 'timeout'],
  [{ stdout: 'login expired' }, 'bad_response: claude output is not JSON'],
  [{ stdout: JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true }) }, 'bad_response: claude reported error_max_turns'],
  [{ exitCode: 1, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate: OAuth session expired and could not be refreshed' }) },
    'auth_expired: claude exited 1: Failed to authenticate: OAuth session expired and could not be refreshed'],
  [{ exitCode: 1, stderr: 'Not logged in · Please run /login\n' }, 'not_logged_in: claude exited 1: Not logged in'],
  // The hub's exact output: no type or subtype, spaces after the colons.
  [{ exitCode: 1, stdout: '{"is_error": true, "result": "Failed to authenticate: OAuth session expired and could not be refreshed"}' },
    'auth_expired: claude exited 1: Failed to authenticate: OAuth session expired and could not be refreshed'],
  [{ exitCode: 1, stdout: `Warning: notice\n${JSON.stringify([{ type: 'system' }, { type: 'result', is_error: true, result: 'Invalid API key · Please run /login' }])}` },
    'not_logged_in: claude exited 1: Invalid API key'],
  [{ stdout: JSON.stringify([{ type: 'system' }, { type: 'result', subtype: 'success', is_error: true, result: 'OAuth session expired and could not be refreshed' }]) },
    'auth_expired: claude reported an error: OAuth session expired'],
  [{ stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 429 rate_limit_error' }) }, 'rate_limited: claude reported an error: API Error: 429'],
  // claude 2.1.341 on a subscription past its weekly cap.
  [{ exitCode: 1, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: true, api_error_status: 429, api_error_type: 'rate_limit_error', api_error: 'usage_limit_reached', result: "You've hit your weekly limit · resets 3pm (Asia/Jakarta)" }) },
    "rate_limited: claude exited 1: You've hit your weekly limit"],
])('a failed run %p is a named failure', async (result, message) => {
  const { spawn } = capture(result)
  expect(await failure(runner(spawn).run(PROMPT))).toStartWith(message)
})

test.each([
  ['a build that ignores --tools', stream({ ...INIT, tools: ['Read', 'Bash'] }, ANSWER, RESULT), 'config_invalid: claude loaded 2 tool(s) although Kinfold turns them off'],
  // Loaded tools stop the provider and keep the events queued, so they are named before the attempt.
  ['loaded tools that ran', stream({ ...INIT, tools: ['Read'] }, { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } }, RESULT), 'config_invalid: claude loaded 1 tool(s)'],
  ['a tool call with none loaded', stream(INIT, { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } }, RESULT), 'tool_attempt: claude output showed 1 tool event(s)'],
  ['a server tool call', stream(INIT, { type: 'assistant', message: { content: [{ type: 'server_tool_use', name: 'web_search' }] } }, RESULT), 'tool_attempt: claude output showed 1 tool event(s)'],
  ['no list of tools', stream(ANSWER, RESULT), 'config_invalid: claude did not say which tools it loaded'],
  ['a list of tools that cannot be read', stream({ ...INIT, tools: 'none' }, ANSWER, RESULT), 'config_invalid: claude did not say which tools it loaded'],
])('%s refuses the reply', async (_name, stdout, message) => {
  const { spawn } = capture({ stdout })
  expect(await failure(runner(spawn).run(PROMPT))).toStartWith(message)
})

test('a run that failed after it loaded tools names the tools, not the exit', async () => {
  const { spawn } = capture({ exitCode: 1, stdout: stream({ ...INIT, tools: ['Read'] }) })
  expect(await failure(runner(spawn).run(PROMPT))).toStartWith('config_invalid: claude loaded 1 tool(s)')
})

test('a refusal never quotes a tool name or the reply', async () => {
  const { spawn } = capture({ stdout: stream({ ...INIT, tools: ['PLANTED-NAME'] }, { ...RESULT, result: 'PLANTED-REPLY' }) })
  expect(await failure(runner(spawn).run(PROMPT))).not.toContain('PLANTED')
})

test('a notice line before the events is skipped', async () => {
  const { spawn } = capture({ stdout: `Warning: notice\n${CLI_RESULT}` })
  expect((await runner(spawn).run(PROMPT)).text).toBe('{"observations":[],"summary":null}')
})

const TOKEN = 'sk-ant-oat01-FAKE-TEST-TOKEN-0000000000'

test('a long-lived token goes to the child in CLAUDE_CODE_OAUTH_TOKEN only: never in argv, never from the parent', async () => {
  const { spawn, requests } = capture()
  const withToken = createClaudeCliRunner({ dataDir: temp.dataDir, model: 'haiku', spawn, which: () => '/opt/bin/claude', parentEnv: { ...PARENT_ENV, CLAUDE_CODE_OAUTH_TOKEN: 'parent-token' }, oauthToken: () => TOKEN })
  await withToken.run(PROMPT)
  expect(requests[0]!.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN)
  expect(requests[0]!.cmd.join(' ')).not.toContain(TOKEN)
  expect(requests[0]!.stdin).not.toContain(TOKEN)
  const noToken = createClaudeCliRunner({ dataDir: temp.dataDir, model: 'haiku', spawn, which: () => '/opt/bin/claude', parentEnv: { ...PARENT_ENV, CLAUDE_CODE_OAUTH_TOKEN: 'parent-token' }, oauthToken: () => null })
  await noToken.run(PROMPT)
  expect(requests[1]!.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
})

test('a token is read for each run, so one saved or removed later applies to the next batch', async () => {
  const { spawn, requests } = capture()
  let stored: string | null = null
  const run = createClaudeCliRunner({ dataDir: temp.dataDir, model: 'haiku', spawn, which: () => '/opt/bin/claude', parentEnv: PARENT_ENV, oauthToken: () => stored })
  await run.run(PROMPT)
  stored = TOKEN
  await run.run(PROMPT)
  expect(requests.map((request) => request.env.CLAUDE_CODE_OAUTH_TOKEN)).toEqual([undefined, TOKEN])
})

test('an expired token fails as auth_expired and says the token is what expired, without the token', async () => {
  const stdout = JSON.stringify({ type: 'result', is_error: true, result: 'Failed to authenticate: OAuth token has expired' })
  const { spawn } = capture({ exitCode: 1, stdout })
  const run = createClaudeCliRunner({ dataDir: temp.dataDir, model: 'haiku', spawn, which: () => '/opt/bin/claude', parentEnv: PARENT_ENV, oauthToken: () => TOKEN })
  const message = await failure(run.run(PROMPT))
  expect(message).toStartWith('auth_expired: claude exited 1 (long-lived token): Failed to authenticate')
  expect(message).not.toContain(TOKEN)
})

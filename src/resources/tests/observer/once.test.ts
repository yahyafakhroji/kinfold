import { afterEach, beforeEach, expect, test } from 'bun:test'
import { observeSessionOnce } from '../../observer/once'
import { OBSERVER_SYSTEM_PROMPT } from '../../observer/prompt'
import type { SpawnFn, SpawnRequest } from '../../observer/runners/claude-cli'
import { getSafety, recordSafety } from '../../store/observer-safety-store'
import { type TempStore, T0, openTempStore, seedEvent, seedSession, stateCounts } from './test-support'

let temp: TempStore
beforeEach(() => {
  temp = openTempStore('kinfold-once-')
})
afterEach(() => temp.cleanup())

const SESSION_TEXT = 'TEXT-FROM-THE-SESSION'
const KEY = { provider: 'codex-cli', cliVersion: '0.166.0', binaryPath: '/opt/bin/codex' } as const

/** A codex on PATH that answers its version, and `stdout` for every model call. */
function codex(stdout: string) {
  const calls: SpawnRequest[] = []
  const spawn: SpawnFn = async (request) => {
    if (request.cmd.includes('--version')) return { exitCode: 0, stdout: 'codex-cli 0.166.0\n', timedOut: false }
    calls.push(request)
    return { exitCode: 0, stdout, timedOut: false }
  }
  return { calls, deps: { spawn, which: () => KEY.binaryPath, parentEnv: { PATH: '/opt/bin' } } }
}

function codexSession(): number {
  const session = seedSession(temp.store, 'codex', 'c1')
  seedEvent(temp.store, session, { kind: 'user_prompt', at: T0, promptNumber: 1, promptText: SESSION_TEXT })
  temp.store.db.run("INSERT INTO observer_settings (host, provider, model, enabled, updated_at) VALUES ('codex', 'codex-cli', 'gpt-5-mini', 1, 1)")
  return session
}

test('a manual run stops at a CLI that failed its safety check, with no model call', async () => {
  const session = codexSession()
  recordSafety(temp.store.db, KEY, 'failed', 'tool_attempt', T0)
  const { calls, deps } = codex('')
  expect(await observeSessionOnce(temp.dataDir, session, () => {}, deps)).toEqual([{ status: 'blocked', errorClass: 'tool_attempt' }])
  expect(calls).toEqual([])
  expect(stateCounts(temp.store, session)).toEqual({ pending: 1 })
})

test('a manual run tests a CLI with no verdict before it gets any session text', async () => {
  const session = codexSession()
  const { calls, deps } = codex(`${JSON.stringify({ type: 'item.completed', item: { id: 'i', type: 'command_execution', command: 'cat notes.txt' } })}\n`)
  expect(await observeSessionOnce(temp.dataDir, session, () => {}, deps)).toEqual([{ status: 'blocked', errorClass: 'tool_attempt' }])
  expect(calls).toHaveLength(1)
  expect(JSON.stringify(calls)).not.toContain(SESSION_TEXT)
  expect(JSON.stringify(calls)).not.toContain(OBSERVER_SYSTEM_PROMPT.split('\n')[0]!)
  expect(getSafety(temp.store.db, KEY)).toMatchObject({ status: 'failed', errorClass: 'tool_attempt' })
})

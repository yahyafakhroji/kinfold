// The smoke's stand-in `claude` has to pass the checks the observer makes on
// the real one. A release is the first run that puts the two together, so this
// runs both stand-ins with the observer's own arguments and prompt, and reads
// the answers with its own parser.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeCliArgs, parseCliResult } from '../../src/resources/observer/runners/claude-cli'
import { buildObserverPrompt } from '../../src/resources/observer/prompt'
import { posixOnly } from '../../test/platform-guards'
import { shellStandIn } from '../smoke'
import { observerShimSource } from './windows'

const MARKER = 'smokeeventabc123'
const EVENT_ID = '01JEVENT000000000000000001'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kinfold-stand-in-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function observed(command: readonly string[]): unknown {
  const payload = JSON.stringify({ assistantText: `The program carried ${MARKER} into memory.` })
  const prompt = buildObserverPrompt([{ eventId: EVENT_ID, sessionId: 1, promptNumber: 1, kind: 'turn_end', toolName: null, payload, withheld: null, occurredAt: 1 }])
  const [, ...args] = claudeCliArgs('claude', 'haiku', prompt.system)
  const run = Bun.spawnSync([...command, ...args], { stdin: new TextEncoder().encode(prompt.user), stdout: 'pipe', stderr: 'pipe' })
  expect([run.exitCode, run.stderr.toString()]).toEqual([0, ''])
  return JSON.parse(parseCliResult(run.stdout.toString(), 'haiku').text)
}

const ANSWER = {
  observations: [{ title: `Smoke event ${MARKER}`, narrative: `The program carried ${MARKER} into memory.`, evidence: { sourceEventIds: [EVENT_ID] } }],
}

posixOnly('sh scripts')('the observer accepts the answer of the sh stand-in', () => {
  const path = join(root, 'claude')
  writeFileSync(path, shellStandIn(MARKER, '/nonexistent/claude'), { mode: 0o755 })
  expect(observed([path])).toMatchObject(ANSWER)
})

test('the observer accepts the answer of the Windows stand-in', () => {
  const path = join(root, 'claude.ts')
  writeFileSync(path, observerShimSource(MARKER, 'C:\\nonexistent\\claude.exe'))
  expect(observed([process.execPath, path])).toMatchObject(ANSWER)
})

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hookSpecFor } from '../../../../plugins/agents/hook-specs'
import { capabilityLine } from '../../../../plugins/agents/profile'
import { GROK_HOOKS_FILE, grokConfigPath } from '../../../../plugins/agents/profiles/grok'
import { jsonAgentFileInstallActions, jsonAgentFileUninstallActions } from '../../../../plugins/agents/families/json-agent'
import { assertWriterContract, fileWriter } from '../../../../plugins/tests/agents/families/writer-contract.test-support'
import { MCP_SERVER_NAME } from '../../../../resources/install-plan/mcp-config'
import { MCP_HOST_ENV } from '../../../../resources/reads/read-reporter'
import { runHook } from '../../../cli/hook'
import { type HookBench, apply, hookBench, profile, writesOf } from './custom-hooks.test-support'

let bench: HookBench
beforeEach(() => {
  bench = hookBench()
})
afterEach(async () => {
  await bench.cleanup()
})

const moved = (raw: Record<string, unknown>, root: string): Record<string, unknown> => ({ ...raw, cwd: root, workspaceRoot: root })
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'StopFailure', 'StopCancelled', 'SessionEnd']
const USER_CONFIG = '[models]\ndefault = "grok-code"\n\n[mcp_servers.linear]\nurl = "https://mcp.linear.app"\n'

test('grok: the hook records and prints nothing, since Grok drops what these hooks print', async () => {
  for (const name of ['session-start', 'user-prompt-submit', 'post-tool-use', 'stop', 'session-end']) {
    expect(await bench.hook('grok', `docs-constructed-${name}.json`, moved)).toBeNull()
  }
  expect(bench.asked).toEqual([])
  expect(hookSpecFor('grok')).toMatchObject({ sessionContextIgnored: true })
  expect(hookSpecFor('grok')?.promptContext).toBeUndefined()
})

test("grok: a Grok payload that reaches Claude Code's hook is left to Grok's own hook, so nothing is recorded twice", async () => {
  const raw = moved(JSON.parse(readFileSync(join(import.meta.dir, '../../../../../test/fixtures/grok/docs-constructed-user-prompt-submit.json'), 'utf8')), bench.root)
  expect(hookSpecFor('claude-code')?.normalize(raw, { now: () => 1, newId: () => 'x' })).toBeNull()
  expect(await runHook(JSON.stringify(raw), bench.dataDir, () => undefined, {}, { fallback: false }, 'claude-code')).toBeNull()
})

test('grok: the hooks go in a file of their own, one shell string per event, and it goes when they do', () => {
  const w = bench.world()
  const path = GROK_HOOKS_FILE.path(w.env)
  expect(path).toBe(join(w.env.homeDir, '.grok', 'hooks', 'kinfold.json'))
  const { write, remove } = fileWriter(path, () => jsonAgentFileInstallActions(w.env, 'grok', GROK_HOOKS_FILE), () => jsonAgentFileUninstallActions(w.env, 'grok', GROK_HOOKS_FILE))
  assertWriterContract(write, remove, [null])
  const json = JSON.parse(write(null) ?? '{}')
  expect(Object.keys(json.hooks)).toEqual(EVENTS)
  const entry = json.hooks.PostToolUse[0].hooks[0]
  // Grok reads no `args`, so the whole command is one string.
  expect(Object.keys(entry)).toEqual(['type', 'command', 'timeout'])
  expect(entry.command).toEndWith('--host grok')
  expect(entry.timeout).toBe(10)
})

test('grok: a full install writes both files, keeps the config, is idempotent and comes out again', async () => {
  const grok = profile('grok')
  const w = bench.world()
  const config = grokConfigPath(w.env)
  mkdirSync(join(w.env.homeDir, '.grok'), { recursive: true })
  writeFileSync(config, USER_CONFIG)
  const planned = await grok.wiring.install(w.env)
  expect(writesOf(planned)).toEqual([GROK_HOOKS_FILE.path(w.env), config])
  apply(planned)
  const text = readFileSync(config, 'utf8')
  expect(text).toStartWith(USER_CONFIG)
  expect(text).toContain(`[mcp_servers.${MCP_SERVER_NAME}]`)
  expect(text).toContain(`${MCP_HOST_ENV} = "grok"`)
  expect(grok.wiring.state(w.env)).toBe('yes')
  expect(await grok.wiring.install(w.env)).toEqual([])
  expect(grok.wiring.line(w.env)).toBe(`hooks yes in ${GROK_HOOKS_FILE.path(w.env)}; MCP yes in ${config}`)
  apply(grok.wiring.uninstall(w.env))
  expect(grok.wiring.state(w.env)).toBe('no')
  expect(existsSync(GROK_HOOKS_FILE.path(w.env))).toBe(false)
  expect(readFileSync(config, 'utf8')).toBe(USER_CONFIG)
})

test('grok: GROK_HOME moves both files, uninstall also clears the default ones, and an unusable one skips Grok with the reason', async () => {
  const w = bench.world()
  apply(await profile('grok').wiring.install(w.env))
  const dir = join(w.root, 'grok-home')
  mkdirSync(dir)
  const real = realpathSync(dir)
  const inside = { ...w.env, grokHomeEnv: dir }
  const planned = await profile('grok').wiring.install(inside)
  expect(writesOf(planned)).toEqual([join(real, 'hooks', 'kinfold.json'), join(real, 'config.toml')])
  expect(w.out).toContain(`grok: GROK_HOME is set; using ${real}`)
  apply(planned)
  apply(profile('grok').wiring.uninstall(inside))
  expect(profile('grok').wiring.state(inside)).toBe('no')
  expect(profile('grok').wiring.state(w.env)).toBe('no')

  const missing = { ...w.env, grokHomeEnv: 'nowhere' }
  expect(await profile('grok').wiring.install(missing)).toEqual([])
  expect(w.out.at(-1)).toContain('grok: GROK_HOME points to "nowhere", but that path does not exist; nothing was wired')
  expect(profile('grok').wiring.state(missing)).toBe('unknown')
})

test('grok: Windows gets search only, and the capability line says why', async () => {
  const grok = profile('grok')
  expect(capabilityLine(grok, 'windows')).toStartWith('search only (no hooks on Windows')
  const w = bench.world('win32')
  expect(writesOf(await grok.wiring.install(w.env))).toEqual([grokConfigPath(w.env)])
  apply(await grok.wiring.install(w.env))
  expect(grok.wiring.state(w.env)).toBe('yes')
})

test('grok: built from the docs, records and searches without context', () => {
  const grok = profile('grok')
  expect(grok).toMatchObject({ id: 'grok', name: 'Grok CLI', verification: 'docs', detection: { binaries: ['grok'] } })
  expect(grok.capabilities('macos')).toEqual({ capture: 'full', context: { sessionStart: false, prompt: false }, search: true, observer: false })
  expect(capabilityLine(grok, 'macos')).toStartWith('captures, search (')
})

// Claude Code, Codex, Cursor and OpenCode each plan their own config file, and
// each gives the user what the shared JSON writer gives the other agents: a
// file Kinfold cannot read costs only that file's part, an uninstall puts the
// user's own bytes back, and a hooks file Kinfold made goes with the hooks.

import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { claudeHookInstallActions, claudeHookUninstallActions } from '../../../plugins/agents/claude-wiring'
import { hostHookInstallActions, hostHookUninstallActions } from '../../../plugins/agents/host-wiring'
import type { Action } from '../../../resources/install-plan/action'
import { type InstallEnv, installPaths } from '../../../resources/install-plan/env'
import { MCP_SERVER_NAME, claudeMcpEntry } from '../../../resources/install-plan/mcp-config'
import { mcpPaths, mcpTarget, opencodeMcpInstallActions, opencodeMcpUninstallActions } from '../../../resources/install-plan/mcp-wiring'
import { EXIT_OK, install } from '../../install/install'
import { applyAction } from '../../install/plan'
import { uninstall } from '../../install/uninstall'
import { type FakeWorld, YES, createWorld } from '../install/test-support'

let world: FakeWorld | null = null
afterEach(async () => {
  await world?.cleanup()
  world = null
})

function fresh(options: Parameters<typeof createWorld>[0] = {}): FakeWorld {
  world = createWorld(options)
  return world
}

interface Planner {
  name: string
  path(env: InstallEnv): string
  install(env: InstallEnv): Action[]
  uninstall(env: InstallEnv): Action[]
}

const CLAUDE: Planner = { name: 'claude-code', path: (env) => installPaths(env).claudeSettings, install: claudeHookInstallActions, uninstall: claudeHookUninstallActions }
const CODEX: Planner = { name: 'codex', path: (env) => installPaths(env).codexHooks, install: (env) => hostHookInstallActions(env, 'codex'), uninstall: (env) => hostHookUninstallActions(env, 'codex') }
const CURSOR: Planner = { name: 'cursor', path: (env) => installPaths(env).cursorHooks, install: (env) => hostHookInstallActions(env, 'cursor'), uninstall: (env) => hostHookUninstallActions(env, 'cursor') }
const OPENCODE: Planner = { name: 'opencode', path: (env) => mcpPaths(env).opencodeConfig, install: opencodeMcpInstallActions, uninstall: opencodeMcpUninstallActions }
const ALL = [CLAUDE, CODEX, CURSOR, OPENCODE].map((planner) => [planner.name, planner] as const)

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

async function applyAll(env: InstallEnv, actions: readonly Action[]): Promise<void> {
  for (const action of actions) await applyAction(env, action)
}

const COMMENTED = '{\n  // mine\n  "a": 1\n}\n'

test.each(ALL)('%s: a config that is not plain JSON is skipped with the reason, on install and on uninstall', (name, planner) => {
  const w = fresh()
  const path = planner.path(w.env)
  put(path, COMMENTED)
  expect(planner.install(w.env)).toEqual([])
  expect(planner.uninstall(w.env)).toEqual([])
  expect(readFileSync(path, 'utf8')).toBe(COMMENTED)
  expect(w.out.filter((line) => line.startsWith(`${name}: `) && line.includes(`skipped; ${path} is not valid JSON; leaving it untouched`))).toHaveLength(2)
})

test.each(ALL)('%s: a config that held only its own keys gets its own bytes back', async (_name, planner) => {
  for (const original of ['{\n    "a":   1\n}\n', '{"a":1}', '{ }\n']) {
    const w = fresh()
    const path = planner.path(w.env)
    put(path, original)
    await applyAll(w.env, planner.install(w.env))
    expect(readFileSync(path, 'utf8')).not.toBe(original)
    await applyAll(w.env, planner.uninstall(w.env))
    expect(readFileSync(path, 'utf8')).toBe(original)
    await w.cleanup()
  }
})

test.each(ALL)('%s: what the user added since stays, and only our entries go', async (_name, planner) => {
  const w = fresh()
  const path = planner.path(w.env)
  put(path, '{"a":1}\n')
  await applyAll(w.env, planner.install(w.env))
  put(path, `${JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), later: true })}\n`)
  await applyAll(w.env, planner.uninstall(w.env))
  const left = readFileSync(path, 'utf8')
  expect(JSON.parse(left)).toMatchObject({ a: 1, later: true })
  expect(left).not.toContain('kinfold')
})

test.each([['codex', CODEX], ['cursor', CURSOR]] as const)('%s: a hooks.json Kinfold made goes on uninstall, with no backup left behind', async (_name, planner) => {
  const w = fresh()
  const path = planner.path(w.env)
  // Twice: a leftover from the first round would make the second round's file look like the user's.
  for (let round = 0; round < 2; round += 1) {
    await applyAll(w.env, planner.install(w.env))
    expect(existsSync(path)).toBe(true)
    await applyAll(w.env, planner.uninstall(w.env))
    expect(readdirSync(dirname(path))).toEqual([])
  }
})

test('a hooks.json Kinfold made stays when the user has put something in it since', async () => {
  const w = fresh()
  const path = CURSOR.path(w.env)
  await applyAll(w.env, CURSOR.install(w.env))
  const theirs = { command: './mine.sh' }
  put(path, JSON.stringify({ version: 1, hooks: { ...JSON.parse(readFileSync(path, 'utf8')).hooks, afterFileEdit: [theirs] } }))
  await applyAll(w.env, CURSOR.uninstall(w.env))
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 1, hooks: { afterFileEdit: [theirs] } })
})

test('uninstall removes the OpenCode plugin when opencode.json cannot be read, and says so again at the end', async () => {
  const w = fresh({ claudeVersion: '2.1.310 (Claude Code)', opencodeVersion: 'opencode v2.1.4', keychainRefs: ['openrouter'] })
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  const { opencodeConfig } = mcpPaths(w.env)
  put(opencodeConfig, COMMENTED)
  w.out.length = 0
  expect(await uninstall(w.env, { dryRun: false, removeCredentials: false })).toBe(EXIT_OK)
  expect(existsSync(installPaths(w.env).opencodePlugin)).toBe(false)
  expect(readFileSync(opencodeConfig, 'utf8')).toBe(COMMENTED)
  const skipped = w.out.findIndex((line) => line.startsWith('opencode: MCP server skipped; '))
  expect(skipped).toBeGreaterThan(w.out.findIndex((line) => line.startsWith('applying ')))
})

test('uninstall unregisters the Claude Code MCP server when settings.json cannot be read', async () => {
  const w = fresh({ claudeVersion: '2.1.310 (Claude Code)' })
  put(installPaths(w.env).claudeSettings, COMMENTED)
  put(mcpPaths(w.env).claudeUserConfig, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: claudeMcpEntry(mcpTarget(w.env)) } }))
  expect(await uninstall(w.env, { dryRun: true, removeCredentials: false })).toBe(EXIT_OK)
  expect(w.out.some((line) => line.includes(`claude mcp remove --scope user ${MCP_SERVER_NAME}`))).toBe(true)
  expect(w.out.some((line) => line.startsWith('claude-code: hooks skipped; '))).toBe(true)
})

test('install wires every other agent when one agent\'s config cannot be read', async () => {
  const w = fresh({ claudeVersion: '2.1.310 (Claude Code)', opencodeVersion: 'opencode v2.1.4', cursorVersion: '2.4.21', keychainRefs: ['openrouter'] })
  put(installPaths(w.env).cursorHooks, COMMENTED)
  put(mcpPaths(w.env).opencodeConfig, COMMENTED)
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(existsSync(installPaths(w.env).claudeSettings)).toBe(true)
  expect(existsSync(installPaths(w.env).opencodePlugin)).toBe(true)
  expect(readFileSync(installPaths(w.env).cursorHooks, 'utf8')).toBe(COMMENTED)
  expect(readFileSync(mcpPaths(w.env).opencodeConfig, 'utf8')).toBe(COMMENTED)
  // The step left to the person carries the entry to paste.
  expect(w.out.find((line) => line.startsWith('opencode: MCP server skipped; '))).toContain(`add it under "mcp" there by hand: {"${MCP_SERVER_NAME}":`)
})

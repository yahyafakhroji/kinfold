// An agent that is said to search memory gets the MCP server that search runs
// on, or a step that says how to add it. Codex reads servers from config.toml
// ([mcp_servers.<name>]) and Cursor from ~/.cursor/mcp.json (mcpServers), and
// both files are the user's: only the kinfold entry is Kinfold's.

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { posixOnly } from '../../../../test/platform-guards'
import { builtProfiles, profileOf } from '../../../plugins/agents/install-profiles'
import { MCP_HOST_ENV } from '../../../resources/reads/read-reporter'
import type { Action } from '../../../resources/install-plan/action'
import { entryCommand } from '../../../resources/install-plan/entry'
import { type InstallEnv, installPaths, platformOf } from '../../../resources/install-plan/env'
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

async function applyAll(env: InstallEnv, actions: readonly Action[]): Promise<void> {
  for (const action of actions) await applyAction(env, action)
}

const wire = async (env: InstallEnv, host: 'codex' | 'cursor'): Promise<void> => applyAll(env, await profileOf(host).wiring.install(env))
const unwire = (env: InstallEnv, host: 'codex' | 'cursor'): Promise<void> => applyAll(env, profileOf(host).wiring.uninstall(env))

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

const codexConfig = (env: InstallEnv): string => join(installPaths(env).codexDir, 'config.toml')
const cursorMcp = (env: InstallEnv): string => join(installPaths(env).cursorDir, 'mcp.json')
const read = (path: string): string => readFileSync(path, 'utf8')

type Server = { command?: string; args?: string[]; env?: Record<string, string> } & Record<string, unknown>
const codexServers = (env: InstallEnv): Record<string, Server> => (Bun.TOML.parse(read(codexConfig(env))) as { mcp_servers?: Record<string, Server> }).mcp_servers ?? {}

const steps = (actions: readonly Action[]): string => JSON.stringify(actions)

test.each(['darwin', 'linux', 'win32'] as const)('on %s, every agent said to search gets the MCP server or a step that adds it', async (platform) => {
  const w = fresh({ platform })
  const { os } = platformOf(w.env)
  const without: string[] = []
  for (const profile of builtProfiles()) {
    if (!profile.capabilities(os).search) continue
    // Every entry Kinfold writes names its agent in this variable, and no hook does.
    const planned = steps(await profile.wiring.install(w.env)).includes(MCP_HOST_ENV)
    if (!planned && !profile.manualSteps(os, w.env).some((step) => step.includes('MCP'))) without.push(profile.id)
  }
  expect(without).toEqual([])
})

describe('Codex', () => {
  const USERS = '# mine\nmodel = "gpt-5"\n\n[projects."/Users/dev/app"]\ntrust_level = "trusted" # keep\n\n[mcp_servers.docs]\ncommand = "npx"\nargs = ["docs"]\n'

  test('the server goes into config.toml beside the user\'s own, and out again byte for byte', async () => {
    const w = fresh()
    const path = codexConfig(w.env)
    put(path, USERS)
    await wire(w.env, 'codex')
    expect(read(path)).toStartWith(USERS)
    const entry = entryCommand(w.env.mode, 'mcp', w.env.dataDir)
    expect(codexServers(w.env)).toEqual({ docs: { command: 'npx', args: ['docs'] }, kinfold: { command: entry.command, args: [...entry.args], env: { [MCP_HOST_ENV]: 'codex' } } })
    expect(await profileOf('codex').wiring.install(w.env)).toEqual([])
    await unwire(w.env, 'codex')
    expect(read(path)).toBe(USERS)
  })

  test('a config.toml Kinfold made goes on uninstall, and so does the hooks file', async () => {
    const w = fresh()
    await wire(w.env, 'codex')
    expect(readdirSync(installPaths(w.env).codexDir).sort()).toEqual(['config.toml', 'hooks.json'])
    await unwire(w.env, 'codex')
    expect(readdirSync(installPaths(w.env).codexDir)).toEqual([])
  })

  test('settings Codex or the user put on the entry survive a re-run, count as in place, and go with the entry', async () => {
    const w = fresh()
    const path = codexConfig(w.env)
    put(path, USERS)
    await wire(w.env, 'codex')
    put(path, `${read(path)}startup_timeout_sec = 30\n\n[mcp_servers.kinfold.tools.search]\napproval_mode = "approve"\n`)
    expect(await profileOf('codex').wiring.install(w.env)).toEqual([])
    // A stale command, as after a move to another program: only what Kinfold wrote is refreshed.
    put(path, read(path).replace(`${w.env.dataDir}"]`, `${w.env.dataDir}-old"]`).replace(`env.${MCP_HOST_ENV} = "codex"\n`, '').concat('\n[mcp_servers.kinfold.env]\nMINE = "1"\n'))
    expect(profileOf('codex').wiring.line(w.env)).toContain(`MCP stale in ${path}`)
    await wire(w.env, 'codex')
    expect(codexServers(w.env).kinfold).toMatchObject({
      args: [...entryCommand(w.env.mode, 'mcp', w.env.dataDir).args],
      startup_timeout_sec: 30,
      env: { MINE: '1', [MCP_HOST_ENV]: 'codex' },
      tools: { search: { approval_mode: 'approve' } },
    })
    expect(await profileOf('codex').wiring.install(w.env)).toEqual([])
    await unwire(w.env, 'codex')
    // A leftover [mcp_servers.kinfold.tools.search] would be a server with no command, which Codex refuses to start with.
    expect(read(path)).toBe(USERS)
  })

  test('a server named kinfold that is not ours stays, on install and on uninstall', async () => {
    const w = fresh()
    const path = codexConfig(w.env)
    const theirs = '[mcp_servers.kinfold]\ncommand = "npx"\nargs = ["theirs"]\n'
    put(path, theirs)
    await wire(w.env, 'codex')
    await unwire(w.env, 'codex')
    expect(read(path)).toBe(theirs)
    expect(w.out).toContain(`codex: an MCP server named kinfold that is not ours is in ${path}; left alone`)
  })

  test('a config.toml Kinfold cannot read keeps its bytes, the hooks are wired, and the lines to add are shown', async () => {
    const w = fresh({ codexVersion: 'codex-cli 0.120.0', keychainRefs: ['openrouter'] })
    const path = codexConfig(w.env)
    const inline = '[mcp_servers.docs]\ncommand = "npx"\nenv = { TOKEN = "x" }\n'
    put(path, inline)
    expect(await install(w.env, YES)).toBe(EXIT_OK)
    expect(read(path)).toBe(inline)
    expect(existsSync(installPaths(w.env).codexHooks)).toBe(true)
    const at = w.out.findIndex((line) => line.startsWith('codex: MCP server skipped; ') && line.endsWith('add these lines at the end of it by hand:'))
    expect(at).toBeGreaterThan(-1)
    const pasted = Bun.TOML.parse(`${inline}\n${w.out.slice(at + 1, at + 5).join('\n')}\n`) as { mcp_servers: Record<string, Server> }
    expect(pasted.mcp_servers.kinfold).toEqual({ command: entryCommand(w.env.mode, 'mcp', w.env.dataDir).command, args: [...entryCommand(w.env.mode, 'mcp', w.env.dataDir).args], env: { [MCP_HOST_ENV]: 'codex' } })
  })

  test('with CODEX_HOME set the server goes there, and uninstall clears ~/.codex too', async () => {
    const w = fresh()
    await wire(w.env, 'codex')
    const old = codexConfig(w.env)
    const home = join(w.home, 'work-codex')
    mkdirSync(home)
    const moved = { ...w.env, codexHomeEnv: home }
    await wire(moved, 'codex')
    expect(codexConfig(moved)).toEndWith(join('work-codex', 'config.toml'))
    expect(read(codexConfig(moved))).toContain('[mcp_servers.kinfold]')
    await unwire(moved, 'codex')
    expect([existsSync(old), existsSync(codexConfig(moved))]).toEqual([false, false])
  })

  test('an unusable CODEX_HOME wires neither the hooks nor the server', async () => {
    const w = fresh()
    expect(await profileOf('codex').wiring.install({ ...w.env, codexHomeEnv: join(w.root, 'gone') })).toEqual([])
  })

  posixOnly('POSIX paths')('a linked config.toml stays a link, also when Kinfold made the file behind it', async () => {
    const w = fresh()
    const path = codexConfig(w.env)
    mkdirSync(join(w.root, 'dotfiles'))
    mkdirSync(dirname(path), { recursive: true })
    const target = join(w.root, 'dotfiles', 'codex.toml')
    symlinkSync(target, path)
    await wire(w.env, 'codex')
    expect(read(target)).toContain('[mcp_servers.kinfold]')
    await unwire(w.env, 'codex')
    expect([read(target), read(path)]).toEqual(['', ''])
  })
})

describe('Cursor', () => {
  const USERS = '{\n    "mcpServers": { "docs": { "url": "https://docs.example/mcp" } }\n}\n'

  test('the server goes into mcp.json beside the user\'s own, and out again byte for byte', async () => {
    const w = fresh()
    const path = cursorMcp(w.env)
    put(path, USERS)
    await wire(w.env, 'cursor')
    const entry = entryCommand(w.env.mode, 'mcp', w.env.dataDir)
    expect(JSON.parse(read(path))).toEqual({
      mcpServers: { docs: { url: 'https://docs.example/mcp' }, kinfold: { type: 'stdio', command: entry.command, args: [...entry.args], env: { [MCP_HOST_ENV]: 'cursor' } } },
    })
    expect(await profileOf('cursor').wiring.install(w.env)).toEqual([])
    expect(profileOf('cursor').wiring.line(w.env)).toBe(`yes in ${installPaths(w.env).cursorHooks}; MCP yes in ${path}`)
    await unwire(w.env, 'cursor')
    expect(read(path)).toBe(USERS)
  })

  test('an mcp.json Kinfold made goes on uninstall, with no backup left behind', async () => {
    const w = fresh()
    for (let round = 0; round < 2; round += 1) {
      await wire(w.env, 'cursor')
      expect(existsSync(cursorMcp(w.env))).toBe(true)
      await unwire(w.env, 'cursor')
      expect(readdirSync(installPaths(w.env).cursorDir)).toEqual([])
    }
  })

  test('an mcp.json with comments keeps its bytes, the hooks are wired, and the entry to add is shown', async () => {
    const w = fresh()
    const path = cursorMcp(w.env)
    put(path, '{ // mine\n}\n')
    await wire(w.env, 'cursor')
    expect(read(path)).toBe('{ // mine\n}\n')
    expect(existsSync(installPaths(w.env).cursorHooks)).toBe(true)
    expect(w.out.find((line) => line.startsWith('cursor: MCP server skipped; '))).toContain('add it under "mcpServers" there by hand: "kinfold": {"type":"stdio"')
  })
})

test('a full uninstall leaves no Kinfold server in Codex or Cursor', async () => {
  const w = fresh({ codexVersion: 'codex-cli 0.120.0', cursorVersion: '2.4.21', keychainRefs: ['openrouter'] })
  put(codexConfig(w.env), 'model = "gpt-5"\n')
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(read(codexConfig(w.env))).toContain('[mcp_servers.kinfold]')
  expect(read(cursorMcp(w.env))).toContain('"kinfold"')
  expect(await uninstall(w.env, { dryRun: false, removeCredentials: false })).toBe(EXIT_OK)
  expect(read(codexConfig(w.env))).toBe('model = "gpt-5"\n')
  expect(existsSync(cursorMcp(w.env))).toBe(false)
})

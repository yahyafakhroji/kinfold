import { DASHBOARD_SESSIONS_FILE } from '../../dashboard/auth'
import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { installPaths } from '../../../resources/install-plan/env'
import { CLAUDE_TOKEN_REF } from '../../../resources/observer/settings'
import { EXIT_BLOCKED, EXIT_OK, install } from '../../install/install'
import { UPDATE_LOCK_FILE, acquireUpdateLock, updateLockHolder } from '../../update/lock'
import { LAUNCHCTL, bootoutArgv } from '../../install/launch-agent'
import { MCP_SERVER_NAME, claudeMcpEntry } from '../../../resources/install-plan/mcp-config'
import { mcpPaths, mcpTarget } from '../../../resources/install-plan/mcp-wiring'
import { pluginFileContent } from '../../install/opencode-shim'
import { type FakeWorld, UID, YES, createWorld, snapshotTree } from './test-support'
import { putObserverSettings } from '../../install/daemon-client'
import { uninstall } from '../../install/uninstall'
import { leftBehindLine } from '../../install/program-files'

let world: FakeWorld | null = null
afterEach(async () => {
  await world?.cleanup()
  world = null
})

const USER_SETTINGS = { theme: 'dark', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard' }] }], Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } }

async function installed(): Promise<FakeWorld> {
  const w = createWorld({ claudeVersion: '2.1.310 (Claude Code)', opencodeVersion: 'opencode v2.1.4', keychainRefs: ['openrouter'] })
  world = w
  const paths = installPaths(w.env)
  mkdirSync(paths.claudeDir, { recursive: true })
  writeFileSync(paths.claudeSettings, `${JSON.stringify(USER_SETTINGS, null, 2)}\n`)
  mkdirSync(paths.opencodePluginsDir, { recursive: true })
  writeFileSync(join(paths.opencodePluginsDir, 'other-plugin.js'), 'export default {}\n')
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  w.commands.length = 0
  w.securityCalls.length = 0
  return w
}

test('uninstall removes only our hooks, the shim and the LaunchAgent; the data dir and keychain stay', async () => {
  const w = await installed()
  const paths = installPaths(w.env)
  expect(await uninstall(w.env, { dryRun: false, removeCredentials: false })).toBe(EXIT_OK)
  expect(JSON.parse(readFileSync(paths.claudeSettings, 'utf8'))).toEqual(USER_SETTINGS)
  expect(existsSync(paths.opencodePlugin)).toBe(false)
  expect(existsSync(join(paths.opencodePluginsDir, 'other-plugin.js'))).toBe(true)
  expect(existsSync(paths.launchAgentPlist)).toBe(false)
  expect(w.commands.filter((c) => c.argv[0] === LAUNCHCTL).map((c) => [...c.argv])).toEqual([
    [LAUNCHCTL, 'print', 'gui/501/dev.kinfold.daemon'],
    [LAUNCHCTL, 'bootout', 'gui/501/dev.kinfold.daemon'],
    // The stop waits until launchd no longer has the job.
    [LAUNCHCTL, 'print', 'gui/501/dev.kinfold.daemon'],
  ])
  expect(existsSync(w.dataDir)).toBe(true)
  expect(w.keychain.has('openrouter')).toBe(true)
  expect(w.out).toContain('kept keychain entry openrouter; remove it with: security delete-generic-password -s kinfold -a openrouter  (or rerun with --remove-credentials)')
  // Only the key that was stored is named: no delete command for an entry that was never there.
  expect(w.out.filter((line) => line.endsWith('(or rerun with --remove-credentials)'))).toHaveLength(1)
  for (const never of ['anthropic', 'openai', 'gemini', 'dashscope', 'openai-compatible']) expect(w.out.some((line) => line.includes(`-a ${never}`))).toBe(false)
  expect(w.out.some((line) => line.startsWith(`kept the data dir ${w.dataDir}`))).toBe(true)
})

test("an agent config that is not valid JSON is skipped and named; the service, the other agents and the program are still removed", async () => {
  const w = await installed()
  const paths = installPaths(w.env)
  // Cursor was never wired here; its hooks file is simply broken.
  mkdirSync(paths.cursorDir, { recursive: true })
  writeFileSync(paths.cursorHooks, '{ "hooks": ')
  w.out.length = 0

  expect(await uninstall(w.env, { dryRun: false, removeCredentials: false })).toBe(EXIT_OK)

  expect(w.out).toContain(`cursor: hooks skipped; ${paths.cursorHooks} is not valid JSON; leaving it untouched`)
  expect(readFileSync(paths.cursorHooks, 'utf8')).toBe('{ "hooks": ')
  expect(JSON.parse(readFileSync(paths.claudeSettings, 'utf8'))).toEqual(USER_SETTINGS)
  expect(existsSync(paths.opencodePlugin)).toBe(false)
  expect(existsSync(paths.launchAgentPlist)).toBe(false)
  expect(existsSync(join(w.dataDir, 'bin'))).toBe(false)
  expect(w.commands.some((c) => c.argv[0] === LAUNCHCTL && c.argv[1] === 'bootout')).toBe(true)
})

test('uninstall removes a program-mode plugin file and leaves other plugins alone', async () => {
  const w = await installed()
  const paths = installPaths(w.env)
  const bundle = [
    '// @bun',
    'var plugin_default = { id: "kinfold", setup() {} };',
    'export { plugin_default as default };',
    '',
  ].join('\n')
  writeFileSync(paths.opencodePlugin, pluginFileContent({ kind: 'program', binPath: join(w.dataDir, 'bin', 'kinfold') }, w.dataDir, bundle))
  expect(await uninstall(w.env, { dryRun: false, removeCredentials: false })).toBe(EXIT_OK)
  expect(existsSync(paths.opencodePlugin)).toBe(false)
  expect(existsSync(join(paths.opencodePluginsDir, 'other-plugin.js'))).toBe(true)
})

test('--remove-credentials deletes our keychain entries through delete-generic-password', async () => {
  const w = await installed()
  expect(await uninstall(w.env, { dryRun: false, removeCredentials: true })).toBe(EXIT_OK)
  expect(w.keychain.has('openrouter')).toBe(false)
  expect(w.securityCalls.map((call) => call.args[0])).toContain('delete-generic-password')
})

test('--remove-credentials also deletes a key name only a fallback uses', async () => {
  const w = await installed()
  await putObserverSettings(w.env, { host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, fallback: { provider: 'openrouter', model: 'a/b', credentialRef: 'spare-key' } })
  w.keychain.add('spare-key')
  expect(await uninstall(w.env, { dryRun: false, removeCredentials: true })).toBe(EXIT_OK)
  expect(w.keychain.has('spare-key')).toBe(false)
})

test('uninstall --dry-run prints the plan and changes nothing', async () => {
  const w = await installed()
  const before = snapshotTree(w.home)
  w.fetches.length = 0
  expect(await uninstall(w.env, { dryRun: true, removeCredentials: true })).toBe(EXIT_OK)
  expect(snapshotTree(w.home)).toEqual(before)
  expect(w.launchd.loaded).toBe(true)
  expect(w.keychain.has('openrouter')).toBe(true)
  expect(w.fetches).toEqual([])
  const plan = w.out.join('\n')
  expect(plan).toContain('/bin/launchctl bootout gui/501/dev.kinfold.daemon')
  expect(plan).toContain(`remove ${installPaths(w.env).opencodePlugin}: the Kinfold OpenCode plugin file`)
  expect(plan).toContain('remove 6 Kinfold hook entries; every other key and hook kept')
  expect(plan).toContain('keychain: /usr/bin/security delete-generic-password -s kinfold -a openrouter')
})

test('a second uninstall has nothing to do, and a foreign file by our plugin name is left alone', async () => {
  const w = await installed()
  await uninstall(w.env, { dryRun: false, removeCredentials: false })
  writeFileSync(installPaths(w.env).opencodePlugin, 'export default { id: "someone-else" }\n')
  w.out.length = 0
  expect(await uninstall(w.env, { dryRun: false, removeCredentials: false })).toBe(EXIT_OK)
  expect(w.out[0]).toContain('is not a Kinfold plugin file; left alone')
  expect(w.out).toContain('nothing to change')
  expect(existsSync(installPaths(w.env).opencodePlugin)).toBe(true)
})

test('the program and libraries are removed after the hosts are unwired, so a failed step leaves them in place', async () => {
  const w = createWorld({
    claudeVersion: '2.1.310 (Claude Code)',
    opencodeVersion: null,
    commandOverride: (argv) => (argv[1] === 'mcp' && argv[2] === 'remove' ? { exitCode: 1, stdout: '' } : undefined),
  })
  world = w
  const program = join(w.dataDir, 'bin', 'kinfold')
  mkdirSync(join(w.dataDir, 'bin'), { recursive: true })
  mkdirSync(join(w.dataDir, 'lib'), { recursive: true })
  writeFileSync(program, 'program')
  writeFileSync(mcpPaths(w.env).claudeUserConfig, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: claudeMcpEntry(mcpTarget(w.env)) } }))

  expect(await uninstall(w.env, { dryRun: false, removeCredentials: false })).not.toBe(EXIT_OK)

  expect(existsSync(program)).toBe(true)
  expect(existsSync(join(w.dataDir, 'lib'))).toBe(true)

  const dry = createWorld({ claudeVersion: '2.1.310 (Claude Code)', opencodeVersion: null })
  await world.cleanup()
  world = dry
  mkdirSync(join(dry.dataDir, 'bin'), { recursive: true })
  writeFileSync(mcpPaths(dry.env).claudeUserConfig, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: claudeMcpEntry(mcpTarget(dry.env)) } }))
  expect(await uninstall(dry.env, { dryRun: true, removeCredentials: false })).toBe(EXIT_OK)
  const lines = dry.out.filter((line) => /^\s+\d+\. /.test(line))
  const mcp = lines.findIndex((line) => line.includes('claude mcp remove'))
  const bin = lines.findIndex((line) => line.includes('the installed kinfold program'))
  expect(mcp).toBeGreaterThanOrEqual(0)
  expect(bin).toBeGreaterThan(mcp)
})

test('uninstall stops and removes the service config through the service', async () => {
  const w = await installed()
  const paths = installPaths(w.env)
  w.out.length = 0
  expect(await uninstall(w.env, { dryRun: true, removeCredentials: false })).toBe(EXIT_OK)
  const plan = w.out.filter((line) => /^ {2}\d+\. /.test(line)).map((line) => line.replace(/^ {2}\d+\. /, ''))
  expect(plan.slice(0, 2)).toEqual([bootoutArgv(UID).join(' '), `remove ${paths.launchAgentPlist}: the LaunchAgent`])
})

test('uninstall names what it had to leave behind and still exits 0', async () => {
  // Only the bin folder is needed, so no install runs first.
  const w = createWorld({ opencodeVersion: undefined, keychainRefs: [] })
  world = w
  const bin = join(w.dataDir, 'bin')
  mkdirSync(bin, { recursive: true })
  w.out.length = 0
  expect(await uninstall(w.env, { dryRun: true, removeCredentials: false })).toBe(EXIT_OK)
  // The same line the recursive remove printed, so the macOS dry run reads as it did.
  expect(w.out.filter((line) => line.endsWith(`. remove ${bin}/: the installed kinfold program`))).toHaveLength(1)
  w.out.length = 0
  const removed: string[] = []
  w.env = { ...w.env, programFiles: { replace: () => {}, removeBinDir: (dir) => (removed.push(dir), ['/d/bin/.kinfold-old-1']) } }
  expect(await uninstall(w.env, { dryRun: false, removeCredentials: false })).toBe(EXIT_OK)
  expect(removed).toEqual([bin])
  expect(w.out).toContain(leftBehindLine('/d/bin/.kinfold-old-1'))
  expect(w.out.find((line) => line.includes(`remove ${bin}/`))).toEndWith('[done]')
})

test('uninstall waits its turn: it refuses while an update runs, and changes nothing', async () => {
  const w = await installed()
  const paths = installPaths(w.env)
  acquireUpdateLock(w.dataDir, { pid: 4242, alive: () => true })
  expect(await uninstall(w.env, { dryRun: false, removeCredentials: false, lock: { alive: () => true } })).toBe(EXIT_BLOCKED)
  expect(w.out).toContain('uninstall: an update is running (pid 4242); run uninstall again when it has finished. Nothing was changed.')
  expect(existsSync(paths.launchAgentPlist)).toBe(true)
  expect(w.commands.filter((c) => c.argv[0] === LAUNCHCTL && c.argv[1] !== 'print')).toEqual([])
  expect(updateLockHolder(w.dataDir, () => true)).toBe(4242)
})

test('uninstall holds the update lock while it runs and lets it go after', async () => {
  const w = await installed()
  let during = null as number | null
  const real = w.env.run
  w.env = { ...w.env, run: async (request) => {
    if (request.argv[1] === 'bootout') during = updateLockHolder(w.dataDir)
    return real(request)
  } }
  expect(await uninstall(w.env, { dryRun: false, removeCredentials: false })).toBe(EXIT_OK)
  expect(during).toBe(process.pid)
  expect(existsSync(join(w.dataDir, UPDATE_LOCK_FILE))).toBe(false)
})

test('--remove-credentials also removes the keys setup stores for the API observers', async () => {
  const w = await installed()
  for (const ref of ['anthropic', 'dashscope', 'openai-compatible']) w.keychain.add(ref)
  expect(await uninstall(w.env, { dryRun: false, removeCredentials: true })).toBe(EXIT_OK)
  for (const ref of ['openrouter', 'anthropic', 'dashscope', 'openai-compatible']) expect(w.keychain.has(ref)).toBe(false)
})

test('uninstall removes a staged release download with the program', async () => {
  const w = createWorld({ claudeVersion: '2.1.310 (Claude Code)', opencodeVersion: null })
  world = w
  mkdirSync(join(w.dataDir, 'updates'), { recursive: true })
  writeFileSync(join(w.dataDir, 'updates', 'kinfold-0.6.0'), 'program')
  writeFileSync(join(w.dataDir, 'updates', 'staged.json'), '{}')
  expect(await uninstall(w.env, { dryRun: false, removeCredentials: false })).toBe(EXIT_OK)
  expect(existsSync(join(w.dataDir, 'updates'))).toBe(false)
  expect(w.out.join('\n')).toContain('the downloaded release waiting to be installed')
})

test('uninstall removes the dashboard sign-ins', async () => {
  const w = createWorld({ claudeVersion: '2.1.310 (Claude Code)', opencodeVersion: null })
  world = w
  writeFileSync(join(w.dataDir, DASHBOARD_SESSIONS_FILE), '{"sessions":[]}')
  expect(await uninstall(w.env, { dryRun: false, removeCredentials: false })).toBe(EXIT_OK)
  expect(existsSync(join(w.dataDir, DASHBOARD_SESSIONS_FILE))).toBe(false)
  expect(w.out.join('\n')).toContain('the dashboard sign-ins')
})

test('uninstall always removes the claude-cli long-lived token, and keeps provider keys unless asked', async () => {
  const w = await installed()
  w.keychain.add(CLAUDE_TOKEN_REF)
  expect(await uninstall(w.env, { dryRun: false, removeCredentials: false })).toBe(EXIT_OK)
  expect(w.keychain.has(CLAUDE_TOKEN_REF)).toBe(false)
  expect(w.keychain.has('openrouter')).toBe(true)
  expect(w.out.join('\n')).not.toContain('FAKE-UNINSTALL-TOKEN')
})

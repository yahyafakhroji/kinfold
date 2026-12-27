import { afterEach, describe, expect, mock, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLAUDE_HOOK_EVENTS, samHookGroup } from '../../../plugins/agents/families/claude-hooks'
import { getObserverSettings } from '../../install/daemon-client'
import { installPaths } from '../../../resources/install-plan/env'
import { type DaemonSituation, EXIT_BLOCKED, EXIT_OK, SETTINGS_NOT_SENT_LINE, install, sameSettings, serviceActions, takeInstallLock } from '../../install/install'
import { UPDATE_LOCK_FILE, acquireUpdateLock, updateLockHolder } from '../../update/lock'
import { LAUNCHCTL, bootoutArgv, bootstrapArgv, launchdPath } from '../../install/launch-agent'
import { LaunchAgentService } from '../../install/service/launch-agent-service'
import { StubService } from '../../install/service/stub-service'
import { entryCommand } from '../../../resources/install-plan/entry'
import { shimContent } from '../../install/opencode-shim'
import { BUN, type FakeWorld, UID, YES, countingService, createWorld, recordingKeyStore, startWorldDaemon } from './test-support'
import { DEFAULT_PORT } from '../../daemon/daemon'
import { NO_DB_KEYS } from '../../../resources/sqlite/keys'
import { openStore } from '../../../resources/store/db'
import { recordSafety } from '../../../resources/store/observer-safety-store'
import { type ObserverSettingsRow, upsertObserverSettings } from '../../../resources/store/observer-settings-store'
import { hostStatusLines, status } from '../../install/status'
import { uninstall } from '../../install/uninstall'
import type { WslStatus } from '../../wsl/entry'
import { posixOnly } from '../../../../test/platform-guards'

// The module is mocked once and answers with whatever wslHooks holds: Bun 1.5.0
// ignores a second mock.module for a module an earlier test file imported. The
// mock lasts for the whole process and other test files use the real hooks, so
// each test puts them back.
const realWsl = { ...(await import('../../wsl/entry')) }
type WslHooks = Pick<typeof realWsl, 'wslInstall' | 'wslStatus' | 'wslUninstall'>
let wslHooks: WslHooks = realWsl
mock.module('../../wsl/entry', () => ({
  ...realWsl,
  wslInstall: (...args: Parameters<WslHooks['wslInstall']>) => wslHooks.wslInstall(...args),
  wslStatus: (...args: Parameters<WslHooks['wslStatus']>) => wslHooks.wslStatus(...args),
  wslUninstall: (...args: Parameters<WslHooks['wslUninstall']>) => wslHooks.wslUninstall(...args),
}))

const CLAUDE = '2.1.310 (Claude Code)'
const OPENCODE = 'opencode v2.1.4'
let world: FakeWorld | null = null
afterEach(async () => {
  await world?.cleanup()
  world = null
})

function both(options: Parameters<typeof createWorld>[0] = {}): FakeWorld {
  world = createWorld({ claudeVersion: CLAUDE, opencodeVersion: OPENCODE, keychainRefs: ['openrouter'], ...options })
  return world
}

const launchctlCalls = (w: FakeWorld): string[][] => w.commands.filter((c) => c.argv[0] === LAUNCHCTL).map((c) => [...c.argv])

async function savedRows(w: FakeWorld): Promise<{ host: string; provider: string; model: string; credentialRef: string | null }[]> {
  const read = await getObserverSettings(w.env)
  if (!read.ok) throw new Error(read.reason)
  return read.view.rows.map(({ host, provider, model, credentialRef }) => ({ host, provider, model, credentialRef }))
}

posixOnly('file modes')('a fresh install wires both hosts, starts the LaunchAgent and saves both observers through the daemon', async () => {
  const w = both()
  const paths = installPaths(w.env)
  expect(await install(w.env, YES)).toBe(EXIT_OK)

  const settings = JSON.parse(readFileSync(paths.claudeSettings, 'utf8'))
  for (const event of CLAUDE_HOOK_EVENTS) expect(settings.hooks[event]).toEqual([samHookGroup(event, { entry: entryCommand(w.env.mode, 'hook', w.dataDir) })])
  expect(readFileSync(paths.opencodePlugin, 'utf8')).toBe(shimContent(join(w.projectRoot, 'src/plugins/plugins/opencode.ts'), w.dataDir))
  expect(launchctlCalls(w)).toEqual([
    [LAUNCHCTL, 'print', `gui/${UID}/dev.kinfold.daemon`],
    [LAUNCHCTL, 'bootstrap', `gui/${UID}`, join(w.home, 'Library/LaunchAgents/dev.kinfold.daemon.plist')],
  ])
  expect(await savedRows(w)).toEqual([
    { host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null },
    { host: 'opencode', provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter' },
  ])
  expect(w.checks.map((s) => `${s.provider}/${s.model}`)).toEqual(['claude-cli/haiku', 'openrouter/openrouter/auto'])
  expect(statSync(w.dataDir).mode & 0o777).toBe(0o700)
  expect(statSync(paths.logsDir).mode & 0o777).toBe(0o700)
  expect(statSync(paths.logFile).mode & 0o777).toBe(0o600)
  expect(w.fetches.filter((f) => f.startsWith('PUT'))).toEqual(['PUT /observer/settings', 'PUT /observer/settings'])
})

posixOnly('POSIX paths')('the plist names the absolute bun and main.ts, keeps the daemon alive and logs to <dataDir>/logs', async () => {
  const w = both()
  await install(w.env, YES)
  const plist = readFileSync(installPaths(w.env).launchAgentPlist, 'utf8')
  expect(plist).toContain(`<key>ProgramArguments</key>\n  <array><string>${BUN}</string><string>${join(w.projectRoot, 'src/controllers/daemon/main.ts')}</string></array>`)
  expect(plist).toContain('<key>RunAtLoad</key><true/>')
  expect(plist).toContain('<key>KeepAlive</key><true/>')
  expect(plist).toContain(`<key>StandardOutPath</key><string>${join(w.dataDir, 'logs/daemon.log')}</string>`)
  expect(plist).toContain(`<key>StandardErrorPath</key><string>${join(w.dataDir, 'logs/daemon.log')}</string>`)
  expect(plist).toContain(`<key>KINFOLD_DATA_DIR</key><string>${w.dataDir}</string>`)
  expect(plist).toContain('<key>PATH</key><string>/opt/fake/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>')
})

posixOnly('POSIX paths')('the plist PATH holds bun, the dirs of claude and git, then system dirs, whatever else the shell PATH has', () => {
  const which = (command: string): string | null => ({ claude: '/home/u/.local/bin/claude', git: '/opt/homebrew/bin/git' })[command] ?? null
  const noisy = '/repo/node_modules/.bin:/home/u/.local/bin:/opt/homebrew/bin:/usr/local/games:relative/bin'
  const quiet = '/opt/homebrew/bin:/home/u/.local/bin'
  const expected = '/opt/bun/bin:/home/u/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin'
  expect(launchdPath({ bunPath: '/opt/bun/bin/bun', pathEnv: noisy }, which)).toBe(expected)
  expect(launchdPath({ bunPath: '/opt/bun/bin/bun', pathEnv: quiet }, which)).toBe(expected)
})

posixOnly('file modes')('unrelated keys and hooks survive, the backup is written once, and a re-run is byte-identical', async () => {
  const w = both()
  const paths = installPaths(w.env)
  mkdirSync(paths.claudeDir, { recursive: true })
  const original = `${JSON.stringify({ theme: 'dark', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard' }] }] } }, null, 2)}\n`
  writeFileSync(paths.claudeSettings, original)
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  const first = readFileSync(paths.claudeSettings, 'utf8')
  const parsed = JSON.parse(first)
  expect(parsed.theme).toBe('dark')
  expect(parsed.hooks.PreToolUse).toEqual([{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard' }] }])
  const backups = readdirSync(paths.claudeDir).filter((name) => name.includes('.kinfold-backup-'))
  expect(backups).toHaveLength(1)
  expect(readFileSync(join(paths.claudeDir, backups[0]!), 'utf8')).toBe(original)
  expect(statSync(join(paths.claudeDir, backups[0]!)).mode & 0o777).toBe(0o600)

  const mtimes = [paths.claudeSettings, paths.opencodePlugin, paths.launchAgentPlist].map((path) => statSync(path).mtimeMs)
  w.commands.length = 0
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(readFileSync(paths.claudeSettings, 'utf8')).toBe(first)
  expect([paths.claudeSettings, paths.opencodePlugin, paths.launchAgentPlist].map((path) => statSync(path).mtimeMs)).toEqual(mtimes)
  expect(readdirSync(paths.claudeDir).filter((name) => name.includes('.kinfold-backup-'))).toHaveLength(1)
  expect(launchctlCalls(w).map((argv) => argv[1])).toEqual(['print'])
})

test('a stale hook path and a stale plugin path from a moved checkout are replaced', async () => {
  const w = both()
  const paths = installPaths(w.env)
  mkdirSync(paths.claudeDir, { recursive: true })
  const old = { entry: { command: BUN, args: ['/old/checkout/src/controllers/cli/hook.ts'] } }
  writeFileSync(paths.claudeSettings, JSON.stringify({ hooks: { Stop: [samHookGroup('Stop', old)] } }))
  mkdirSync(paths.opencodePluginsDir, { recursive: true })
  writeFileSync(paths.opencodePlugin, 'export { default } from "/old/checkout/src/plugins/plugins/opencode.ts";\n')
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  const text = readFileSync(paths.claudeSettings, 'utf8')
  expect(text).not.toContain('/old/checkout')
  expect(JSON.parse(text).hooks.Stop).toEqual([samHookGroup('Stop', { entry: entryCommand(w.env.mode, 'hook', w.dataDir) })])
  expect(readFileSync(paths.opencodePlugin, 'utf8')).not.toContain('/old/checkout')
  expect(w.out.some((line) => line.includes('replace Kinfold hooks for Stop'))).toBe(true)
  expect(w.out.some((line) => line.includes('replacing a stale plugin path'))).toBe(true)
})

test('settings.json that does not parse stays as it is, and the rest of the install goes on without the Claude Code hooks', async () => {
  const w = both()
  const paths = installPaths(w.env)
  mkdirSync(paths.claudeDir, { recursive: true })
  writeFileSync(paths.claudeSettings, '{ "theme": "dark", oops ')
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(readFileSync(paths.claudeSettings, 'utf8')).toBe('{ "theme": "dark", oops ')
  expect(readdirSync(paths.claudeDir)).toEqual(['settings.json'])
  expect(existsSync(paths.launchAgentPlist)).toBe(true)
  expect(existsSync(paths.opencodePlugin)).toBe(true)
  expect(w.out).toContain(`claude-code: hooks skipped; ${paths.claudeSettings} is not valid JSON; leaving it untouched`)
})

test('OpenCode 1.x is refused while Claude Code still installs', async () => {
  const w = both({ opencodeVersion: '1.18.35' })
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(existsSync(installPaths(w.env).claudeSettings)).toBe(true)
  expect(existsSync(installPaths(w.env).opencodePlugin)).toBe(false)
  expect(w.out).toContain('host opencode 1.18.35: skip (OpenCode 1.18.35 is not supported: the plugin needs OpenCode 2.0 or later)')
  expect((await savedRows(w)).map((row) => row.host)).toEqual(['claude-code'])
})

test('--observer sets one host and --yes keeps the default for the other', async () => {
  const w = both()
  const options = { ...YES, flags: [{ host: 'opencode' as const, provider: 'claude-cli' as const, model: 'sonnet' }] }
  expect(await install(w.env, options)).toBe(EXIT_OK)
  expect(await savedRows(w)).toEqual([
    { host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null },
    { host: 'opencode', provider: 'claude-cli', model: 'sonnet', credentialRef: null },
  ])
})

posixOnly('file modes')('the data dir permission fix reports each path with its old and new mode', async () => {
  const w = both({ opencodeVersion: null })
  mkdirSync(join(w.dataDir, 'spool'), { recursive: true })
  writeFileSync(join(w.dataDir, 'memory.db'), '', { mode: 0o644 })
  writeFileSync(join(w.dataDir, 'spool', 'e.json'), '{}', { mode: 0o640 })
  chmodSync(join(w.dataDir, 'memory.db'), 0o644)
  chmodSync(join(w.dataDir, 'spool', 'e.json'), 0o640)
  chmodSync(w.dataDir, 0o755)
  chmodSync(join(w.dataDir, 'spool'), 0o755)
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  const lines = w.out.join('\n')
  for (const expected of ['chmod <dataDir>/. 0755 -> 0700', 'chmod <dataDir>/memory.db 0644 -> 0600', 'chmod <dataDir>/spool 0755 -> 0700', 'chmod <dataDir>/spool/e.json 0640 -> 0600']) {
    expect(lines).toContain(expected)
  }
  expect(statSync(join(w.dataDir, 'memory.db')).mode & 0o777).toBe(0o600)
  expect(statSync(join(w.dataDir, 'spool')).mode & 0o777).toBe(0o700)
})

test('the non-macOS line names the program', async () => {
  const w = both({ opencodeVersion: undefined, keychainRefs: [] })
  // A stub stands in for the Linux service, so this test never depends on the real one's text.
  const linux = { ...w.env, platform: 'linux' as const }
  await install({ ...linux, service: new StubService(linux, 'test service') }, YES)
  const line = w.out.find((l) => l.startsWith('test service: '))
  expect(line).toBe(`test service: not set up on this platform yet; start the daemon yourself with: ${BUN} ${join(w.projectRoot, 'src/controllers/daemon/main.ts')}`)
  expect(line).not.toContain('bun run daemon')
})

test('with the daemon down, a saved observer read from the store gets no PUT, so a stale read can never overwrite newer settings', async () => {
  const w = both()
  const store = openStore(w.dataDir, { keys: NO_DB_KEYS })
  upsertObserverSettings(store.db, { host: 'opencode', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true }, 1)
  store.db.close()
  expect(await install(w.env, { ...YES, dryRun: true })).toBe(EXIT_OK)
  const plan = w.out.join('\n')
  expect(plan).not.toContain('PUT /observer/settings host=opencode')
  // A host with no saved row still gets its default saved.
  expect(plan).toContain('PUT /observer/settings host=claude-code provider=claude-cli')
  expect(plan).toContain('credentialRef=none mode=default')
})

test('with the daemon down, --observer-mode on a saved observer is still sent, since the change is the person\'s own', async () => {
  const w = both()
  const store = openStore(w.dataDir, { keys: NO_DB_KEYS })
  upsertObserverSettings(store.db, { host: 'opencode', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true }, 1)
  store.db.close()
  expect(await install(w.env, { ...YES, dryRun: true, modes: [{ host: 'opencode', mode: 'save' }] })).toBe(EXIT_OK)
  expect(w.out.join('\n')).toContain('PUT /observer/settings host=opencode provider=claude-cli model=haiku credentialRef=none mode=save')
  w.out.length = 0
  // The mode it already has changes nothing, so nothing is sent.
  expect(await install(w.env, { ...YES, dryRun: true, modes: [{ host: 'opencode', mode: 'default' }] })).toBe(EXIT_OK)
  expect(w.out.join('\n')).not.toContain('PUT /observer/settings host=opencode')
})

test('a re-run with the daemon down still clears a failed safety row for a saved CLI observer', async () => {
  const w = both()
  const store = openStore(w.dataDir, { keys: NO_DB_KEYS })
  upsertObserverSettings(store.db, { host: 'opencode', provider: 'codex-cli', model: 'gpt-5', credentialRef: null, enabled: true }, 1)
  recordSafety(store.db, { provider: 'codex-cli', cliVersion: '1.0.0', binaryPath: '/opt/fake/bin/codex' }, 'failed', 'tool_attempt', 1)
  store.db.close()
  expect(await install(w.env, { ...YES, dryRun: true })).toBe(EXIT_OK)
  const plan = w.out.join('\n')
  expect(plan).toContain('PUT /observer/settings host=opencode provider=codex-cli model=gpt-5')
})

test('a re-run with the daemon down gives a saved observer without a failed safety row no PUT', async () => {
  const w = both()
  const store = openStore(w.dataDir, { keys: NO_DB_KEYS })
  upsertObserverSettings(store.db, { host: 'opencode', provider: 'codex-cli', model: 'gpt-5', credentialRef: null, enabled: true }, 1)
  recordSafety(store.db, { provider: 'opencode-cli', cliVersion: '1.0.0', binaryPath: '/opt/fake/bin/opencode' }, 'failed', 'tool_attempt', 1)
  store.db.close()
  expect(await install(w.env, { ...YES, dryRun: true })).toBe(EXIT_OK)
  expect(w.out.join('\n')).not.toContain('PUT /observer/settings host=opencode')
})

const FREE_FALLBACK = { provider: 'openrouter', model: 'a/b:free', credentialRef: 'openrouter' } as const
const settingsPuts = (w: FakeWorld): string[] => w.out.filter((line) => line.includes('PUT /observer/settings host='))

test('adding a fallback by flag while the saved main model is out of usage plans one PUT and never calls the main model', async () => {
  const w = both({ opencodeVersion: null })
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  w.out.length = 0
  w.checks.length = 0
  expect(await install(w.env, { ...YES, fallbacks: [{ host: 'claude-code', fallback: FREE_FALLBACK }] })).toBe(EXIT_OK)
  expect(w.checks.map((settings) => settings.provider)).toEqual(['openrouter'])
  expect(settingsPuts(w)).toHaveLength(1)
  expect(settingsPuts(w)[0]).toContain('provider=claude-cli model=haiku credentialRef=none mode=default fallback=openrouter:a/b:free')
  expect(w.out.some((line) => line.startsWith('observer claude-code: claude-cli/haiku; falls back to OpenRouter free model · a/b:free (saved); '))).toBe(true)
  expect(w.out.some((line) => line.startsWith('observer claude-code: ') && line.endsWith('; check unchanged; fallback check ok'))).toBe(true)
  const read = await getObserverSettings(w.env)
  expect(read.ok && read.view.rows[0]?.fallback).toEqual(FREE_FALLBACK)
  // The same install again changes nothing.
  w.out.length = 0
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(settingsPuts(w)).toEqual([])
})

test('an install with no --yes and no terminal keeps the saved fallback of an agent --observer answers', async () => {
  const w = both({ opencodeVersion: null })
  expect(await install(w.env, { ...YES, fallbacks: [{ host: 'claude-code', fallback: FREE_FALLBACK }] })).toBe(EXIT_OK)
  expect(await install(w.env, { ...YES, yes: false, flags: [{ host: 'claude-code', provider: 'claude-cli', model: 'sonnet' }] })).toBe(EXIT_OK)
  const read = await getObserverSettings(w.env)
  expect(read.ok && read.view.rows[0]).toMatchObject({ model: 'sonnet', fallback: FREE_FALLBACK })
})

test('with the daemon down, a saved observer whose fallback changed is still sent, and one unchanged is not', async () => {
  const w = both({ opencodeVersion: null })
  const store = openStore(w.dataDir, { keys: NO_DB_KEYS })
  upsertObserverSettings(store.db, { host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, fallback: FREE_FALLBACK }, 1)
  store.db.close()
  expect(await install(w.env, { ...YES, dryRun: true })).toBe(EXIT_OK)
  expect(settingsPuts(w)).toEqual([])
  expect(await install(w.env, { ...YES, dryRun: true, fallbacks: [{ host: 'claude-code', fallback: null }] })).toBe(EXIT_OK)
  expect(settingsPuts(w)).toHaveLength(1)
  expect(settingsPuts(w)[0]).toEndWith(' fallback=none')
})

test('a failed safety check of the fallback\'s CLI gets its PUT too, with the daemon down or up', async () => {
  const w = both({ opencodeVersion: null })
  const store = openStore(w.dataDir, { keys: NO_DB_KEYS })
  upsertObserverSettings(store.db, { host: 'claude-code', provider: 'openrouter', model: 'openrouter/auto', credentialRef: 'openrouter', enabled: true, fallback: { provider: 'codex-cli', model: 'gpt-5', credentialRef: null } }, 1)
  recordSafety(store.db, { provider: 'codex-cli', cliVersion: '1.0.0', binaryPath: '/opt/fake/bin/codex' }, 'failed', 'tool_attempt', 1)
  store.db.close()
  expect(await install(w.env, { ...YES, dryRun: true })).toBe(EXIT_OK)
  expect(settingsPuts(w)).toHaveLength(1)
  w.out.length = 0
  const daemon = startWorldDaemon(w, w.dataDir)
  try {
    expect(await install(w.env, { ...YES, dryRun: true, takeover: true })).toBe(EXIT_OK)
    expect(settingsPuts(w)).toHaveLength(1)
  } finally {
    await daemon.stop()
  }
})

/** A store with a saved fallback that install cannot read (a -wal without its -shm) and the daemon can. */
function unreadableStore(w: FakeWorld): void {
  const store = openStore(w.dataDir, { keys: NO_DB_KEYS })
  upsertObserverSettings(store.db, { host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, fallback: FREE_FALLBACK }, 1)
  store.db.close()
  writeFileSync(join(w.dataDir, 'memory.db-wal'), Buffer.alloc(4096, 1))
}

test('--observer over settings that cannot be read keeps the saved fallback', async () => {
  const w = both({ opencodeVersion: null })
  unreadableStore(w)
  expect(await install(w.env, { ...YES, flags: [{ host: 'claude-code', provider: 'claude-cli', model: 'sonnet' }] })).toBe(EXIT_OK)
  const read = await getObserverSettings(w.env)
  expect(read.ok && read.view.rows[0]).toMatchObject({ model: 'sonnet', fallback: FREE_FALLBACK })
  expect(w.out).toContain('fallback for claude-code: the saved one could not be read; if there is one, it is kept')
})

test('an unread fallback on the new main model\'s service fails with the flag that settles it', async () => {
  const w = both({ opencodeVersion: null })
  unreadableStore(w)
  expect(await install(w.env, { ...YES, flags: [{ host: 'claude-code', provider: 'openrouter', model: 'x/y' }] })).toBe(1)
  expect(w.out.at(-1)).toContain('pick another service, or none; pass --observer-fallback claude-code=none, or name a fallback on another service')
})

test('a reinstall keeps a saved fallback on a provider this build does not know', async () => {
  const w = both({ opencodeVersion: null })
  const store = openStore(w.dataDir, { keys: NO_DB_KEYS })
  upsertObserverSettings(store.db, { host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, fallback: { ...FREE_FALLBACK, provider: 'nope' as 'openrouter' } }, 1)
  store.db.close()
  expect(await install(w.env, { ...YES, modes: [{ host: 'claude-code', mode: 'save' }] })).toBe(EXIT_OK)
  const read = await getObserverSettings(w.env)
  expect(read.ok && read.view.rows[0]).toMatchObject({ schedule: 'save', fallback: { provider: 'nope' } })
})

test('--yes finishes with a saved fallback whose key is missing', async () => {
  const w = both({ opencodeVersion: null })
  const store = openStore(w.dataDir, { keys: NO_DB_KEYS })
  upsertObserverSettings(store.db, { host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, fallback: { provider: 'anthropic-api', model: 'm', credentialRef: 'anthropic' } }, 1)
  store.db.close()
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(w.out).toContain('fallback for claude-code: anthropic key missing; it cannot run until you add one')
})

test('the keys of a main model and of its fallback are both stored', async () => {
  const w = both({ opencodeVersion: null, keychainRefs: [], interactive: true, secrets: ['main-key', 'fallback-key'] })
  const flags = [{ host: 'claude-code', provider: 'openrouter', model: 'x/y' }] as const
  const fallbacks = [{ host: 'claude-code', fallback: { provider: 'anthropic-api', model: 'claude-haiku-5-5', credentialRef: 'anthropic' } }] as const
  expect(await install(w.env, { ...YES, yes: false, hosts: ['claude-code'], flags, fallbacks })).toBe(EXIT_OK)
  expect(w.keychainValues.get('openrouter')).toBe('main-key')
  expect(w.keychainValues.get('anthropic')).toBe('fallback-key')
})

const DOWN: DaemonSituation = { health: { up: false, reason: 'test' }, loaded: false, legacyLoaded: false, pid: null, port: DEFAULT_PORT, foreign: false }

test('the install plan starts and stops through the service', async () => {
  const w = both()
  const service = new LaunchAgentService(w.env)
  const start = { kind: 'service', step: 'start', description: bootstrapArgv(w.env).join(' ') } as const
  const stop = { kind: 'service', step: 'stop', description: bootoutArgv(UID).join(' ') } as const
  const fresh = serviceActions(w.env, service, DOWN, false, false, DEFAULT_PORT)
  expect(fresh.filter((action) => action.kind === 'service' || action.kind === 'wait-health')).toEqual([start, { kind: 'wait-health' }])

  // Dry-run text is the launchctl argv it always was.
  expect(await install(w.env, { ...YES, dryRun: true })).toBe(EXIT_OK)
  const plistPath = join(w.home, 'Library/LaunchAgents/dev.kinfold.daemon.plist')
  expect(w.out.some((line) => /^ {2}\d+\. /.test(line) && line.endsWith(`. ${LAUNCHCTL} bootstrap gui/${UID} ${plistPath}`))).toBe(true)

  expect(await install(w.env, YES)).toBe(EXIT_OK)
  const loaded: DaemonSituation = { ...DOWN, loaded: true, health: { up: true, version: 'x', schemaVersion: 1 } as DaemonSituation['health'] }
  const moved = serviceActions(w.env, service, loaded, false, false, 4001)
  expect(moved.filter((action) => action.kind === 'service')).toEqual([stop, start])
})

/** A linux world whose service is a counted stub, and the total time install slept. */
function stubWorld(reason?: string): { w: FakeWorld; service: ReturnType<typeof countingService>; slept: () => number } {
  const w = both({ platform: 'linux', opencodeVersion: undefined, keychainRefs: [] })
  const service = countingService(new StubService(w.env, 'test service'), reason)
  let slept = 0
  w.env = { ...w.env, service, sleep: async (ms) => void (slept += ms) }
  return { w, service, slept: () => slept }
}

const planLines = (w: FakeWorld): string[] => w.out.filter((line) => /^ {2}\d+\. /.test(line))

test('an unavailable service keeps the manual start line and is never started or stopped', async () => {
  const { w, service, slept } = stubWorld()
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  const daemon = `${BUN} ${join(w.projectRoot, 'src/controllers/daemon/main.ts')}`
  expect(w.out).toContain(`test service: not set up on this platform yet; start the daemon yourself with: ${daemon}`)
  expect(w.out).toContain(SETTINGS_NOT_SENT_LINE)
  const plan = planLines(w).join('\n')
  expect(plan).not.toContain('GET /health')
  expect(plan).not.toContain('PUT /observer/settings')
  expect(plan).not.toContain('not supported on this platform yet')
  expect(slept()).toBeLessThan(1_000)
  expect(service.steps).toEqual([])

  const other = stubWorld('no manager (x)')
  expect(await install(other.w.env, YES)).toBe(EXIT_OK)
  expect(other.w.out).toContain(`test service: no manager (x); start the daemon yourself with: ${BUN} ${join(other.w.projectRoot, 'src/controllers/daemon/main.ts')}`)
  expect(other.service.steps).toEqual([])
  await other.w.cleanup()
})

test('with an unavailable service a running daemon still gets the settings', async () => {
  const { w, service } = stubWorld()
  // A plaintext store, as one started by hand before any key store existed.
  openStore(w.dataDir, { keys: NO_DB_KEYS }).db.close()
  const daemon = startWorldDaemon(w, w.dataDir)
  try {
    expect(await install(w.env, YES)).toBe(EXIT_OK)
    const plan = planLines(w).join('\n')
    expect(plan).toContain('PUT /observer/settings host=claude-code')
    expect(plan).not.toContain('GET /health')
    expect(plan).not.toContain('not supported on this platform yet')
    expect(w.out).not.toContain(SETTINGS_NOT_SENT_LINE)
    expect(w.fetches).toContain('PUT /observer/settings')
    expect(service.steps).toEqual([])
  } finally {
    await daemon.stop()
  }
})

const RESTART_LINE = 'test service: restart the daemon you started so it picks up the new key or library'

test('with an unavailable service, a new HMAC master tells the user to restart the daemon they started', async () => {
  const { w, service } = stubWorld()
  w.env = { ...w.env, keyStore: recordingKeyStore() }
  openStore(w.dataDir, { keys: NO_DB_KEYS }).db.close()
  const daemon = startWorldDaemon(w, w.dataDir)
  try {
    expect(await install(w.env, { ...YES, dryRun: true })).toBe(EXIT_OK)
    expect(planLines(w).some((line) => line.includes('hmac-master'))).toBe(true)
    expect(w.out).toContain(RESTART_LINE)
    expect(service.steps).toEqual([])
  } finally {
    await daemon.stop()
  }
  // With nothing running there is nothing to restart.
  w.out.length = 0
  expect(await install(w.env, { ...YES, dryRun: true })).toBe(EXIT_OK)
  expect(w.out).not.toContain(RESTART_LINE)
})

interface WslCalls {
  install: number
  status: number
  uninstall: number
}

/** Stand-ins for the three WSL hooks that count their calls and answer what they are given. */
function countingWslHooks(answers: { install?: number | null; status?: WslStatus | null; uninstall?: number | null } = {}): WslCalls {
  const calls = { install: 0, status: 0, uninstall: 0 }
  wslHooks = {
    wslInstall: async () => (calls.install += 1, answers.install ?? null),
    wslStatus: async () => (calls.status += 1, answers.status ?? null),
    wslUninstall: async () => (calls.uninstall += 1, answers.uninstall ?? null),
  }
  return calls
}

async function runAllThree(w: FakeWorld): Promise<void> {
  await install(w.env, { ...YES, dryRun: true })
  await status(w.env)
  await uninstall(w.env, { dryRun: true, removeCredentials: false })
}

test('the WSL hooks run first only inside WSL', async () => {
  try {
    for (const [platform, wsl, expected] of [['linux', true, 1], ['darwin', false, 0], ['linux', false, 0], ['darwin', true, 0]] as const) {
      const calls = countingWslHooks()
      const w = both({ platform })
      w.env = { ...w.env, wsl }
      await runAllThree(w)
      expect(calls).toEqual({ install: expected, status: expected, uninstall: expected })
      await w.cleanup()
      world = null
    }

    countingWslHooks({ install: 3, uninstall: 4, status: { lines: ['WSL (preview): x'], replaces: true } })
    const w = both({ platform: 'linux' })
    w.env = { ...w.env, wsl: true }
    expect(await install(w.env, YES)).toBe(3)
    expect(w.out).toEqual([])
    expect(existsSync(w.dataDir) ? readdirSync(w.dataDir).sort() : []).toEqual(['lib'])
    expect(await status(w.env)).toBe(EXIT_OK)
    expect(w.out).toEqual(['WSL (preview): x'])
    w.out.length = 0
    expect(await uninstall(w.env, { dryRun: false, removeCredentials: false })).toBe(4)
    expect(w.out).toEqual([])

    countingWslHooks({ status: { lines: ['WSL (preview): y'], replaces: false } })
    expect(await status(w.env)).toBe(EXIT_OK)
    expect(w.out[0]).toBe('WSL (preview): y')
    expect(w.out).toContain('hosts:')
  } finally {
    wslHooks = realWsl
  }
})

test('WSL hooks that return null change nothing', async () => {
  // Null hooks stand in for the real module, so this holds whatever src/controllers/wsl/entry.ts becomes.
  wslHooks = { wslInstall: async () => null, wslStatus: async () => null, wslUninstall: async () => null }
  try {
    const outputs: string[][] = []
    const codes: number[][] = []
    for (const wsl of [false, true]) {
      const w = both({ platform: 'linux' })
      w.env = { ...w.env, wsl }
      const run = [await install(w.env, YES), await status(w.env), await uninstall(w.env, { dryRun: false, removeCredentials: false })]
      codes.push(run)
      outputs.push(w.out.map((line) => line.replaceAll(w.root, '<root>').replace(/\b(port|pid) \d+/g, '$1 <n>').replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:<port>')))
      await w.cleanup()
      world = null
    }
    expect(outputs[1]).toEqual(outputs[0])
    expect(codes[1]).toEqual(codes[0])
    expect(outputs[0]?.length).toBeGreaterThan(0)
  } finally {
    wslHooks = realWsl
  }
})

test('a WSL status that throws prints an unknown line and status goes on', async () => {
  wslHooks = { ...realWsl, wslStatus: async () => { throw new Error('powershell.exe exited 1') } }
  try {
    const w = both({ platform: 'linux' })
    w.env = { ...w.env, wsl: true }
    expect(await status(w.env)).toBe(EXIT_OK)
    expect(w.out[0]).toBe('WSL (preview): status unknown (powershell.exe exited 1)')
    expect(w.out[1]).toBe('hosts:')
  } finally {
    wslHooks = realWsl
  }
})

// The pinned lines use POSIX separators.
test.skipIf(process.platform === 'win32')('hostStatusLines returns exactly the macOS host and MCP lines status prints', async () => {
  const w = both()
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  w.out.length = 0
  expect(await status(w.env)).toBe(EXIT_OK)
  const printed = w.out.slice(1, w.out.findIndex((line) => line.startsWith('service (')))
  expect(w.out[0]).toBe('hosts:')
  expect(printed.length).toBeGreaterThan(4)
  expect(await hostStatusLines(w.env)).toEqual(printed)
  const normalized = (await hostStatusLines(w.env)).map((line) => line.replaceAll(w.home, '<home>').replaceAll(w.root, '<root>'))
  expect(normalized).toEqual([
    '  claude-code: detected 2.1.310 (Claude Code); wired: yes in <home>/.claude/settings.json; captures, context at start and on each prompt, search',
    '  opencode: detected 2.1.4; wired: yes in <home>/.config/opencode/plugins/kinfold.js; captures, search',
    `  continue: not detected (no safe signal for an IDE extension; name it with --hosts continue); wired: MCP not written (YAML config); run \`kinfold install --hosts continue --dry-run\` to print the block to add; Continue has no hooks; search needs the MCP block added to ~/.continue/config.yaml by hand; built from the docs, not yet checked against a real run`,
    `  not found: codex, cursor, gemini-cli, qwen-code, factory-droid, devin, kilo-code, cline, copilot, antigravity, junie, kiro, amp, kimi-code, auggie, goose, crush, zed, warp, grok`,
    'mcp server <root>/checkout/src/controllers/mcp/server.ts:',
    '  claude-code: no in <home>/.claude.json',
    '  opencode: yes in <home>/.config/opencode/opencode.json',
  ])
})

test('install records auto-update as off unless it is asked for, --no-auto-update as off, and keeps the notice an older install is owed', async () => {
  const w = both()
  const record = (): unknown => JSON.parse(readFileSync(join(w.dataDir, 'install.json'), 'utf8'))
  // Releases are not signed yet, so a new install checks and tells, and installs nothing by itself.
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(record()).toMatchObject({ updates: 'notify', updateCheck: true, autoUpdate: false })
  expect(record()).not.toHaveProperty('autoUpdateIntro')
  expect(await install(w.env, { ...YES, updates: 'patch' })).toBe(EXIT_OK)
  expect(record()).toMatchObject({ updates: 'patch', autoUpdate: true })
  // The choice is kept by a later plain run.
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(record()).toMatchObject({ autoUpdate: true })
  expect(await install(w.env, { ...YES, noAutoUpdate: true })).toBe(EXIT_OK)
  expect(record()).toMatchObject({ autoUpdate: false })
  // A later plain run keeps the saved choice.
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(record()).toMatchObject({ autoUpdate: false })

  // An install from before auto-update: on, and its user has not been told.
  writeFileSync(join(w.dataDir, 'install.json'), JSON.stringify({ channel: 'npx', updateCheck: true, firstInstalledAt: 5 }))
  expect(await install(w.env, { ...YES, noUpdateCheck: true })).toBe(EXIT_OK)
  expect(record()).toMatchObject({ updateCheck: false, autoUpdate: true, autoUpdateIntro: true, firstInstalledAt: 5 })
})

test('KINFOLD_NO_AUTO_UPDATE=1 at install is saved, so the daemon, which never sees the shell, honours it', async () => {
  const w = both()
  w.env = { ...w.env, envVars: { ...w.env.envVars, KINFOLD_NO_AUTO_UPDATE: '1' } }
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(JSON.parse(readFileSync(join(w.dataDir, 'install.json'), 'utf8'))).toMatchObject({ autoUpdate: false })
})

test('install saves the agent homes it ran with, and drops one that is no longer set', async () => {
  const w = both()
  const record = (): Record<string, unknown> => JSON.parse(readFileSync(join(w.dataDir, 'install.json'), 'utf8')) as Record<string, unknown>
  w.env = { ...w.env, xdgConfigHomeEnv: join(w.home, '.xdg') }
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(record().agentHomes).toEqual({ XDG_CONFIG_HOME: join(w.home, '.xdg') })
  w.env = { ...w.env, xdgConfigHomeEnv: undefined }
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(record()).not.toHaveProperty('agentHomes')
})

test('KINFOLD_NO_UPDATE_CHECK=1 at install is saved, like KINFOLD_NO_AUTO_UPDATE', async () => {
  const w = both()
  w.env = { ...w.env, envVars: { ...w.env.envVars, KINFOLD_NO_UPDATE_CHECK: '1' } }
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(JSON.parse(readFileSync(join(w.dataDir, 'install.json'), 'utf8'))).toMatchObject({ updateCheck: false })
})

test('install --auto-update turns auto-update back on', async () => {
  const w = both()
  const autoUpdate = (): unknown => (JSON.parse(readFileSync(join(w.dataDir, 'install.json'), 'utf8')) as Record<string, unknown>).autoUpdate
  expect(await install(w.env, { ...YES, noAutoUpdate: true })).toBe(EXIT_OK)
  expect(autoUpdate()).toBe(false)
  expect(await install(w.env, { ...YES, autoUpdate: true })).toBe(EXIT_OK)
  expect(autoUpdate()).toBe(true)
})

// ---- install and the update lock ----

test('install waits its turn: it refuses while an update runs, and changes nothing', async () => {
  const w = both()
  mkdirSync(w.dataDir, { recursive: true })
  acquireUpdateLock(w.dataDir, { pid: 4242, alive: () => true })
  expect(await install(w.env, { ...YES, lock: { alive: () => true, parentPid: 1 } })).toBe(EXIT_BLOCKED)
  expect(w.out.at(-1)).toBe('install: an update is running (pid 4242); run install again when it has finished. Nothing was changed.')
  // The read-only `launchctl print` has run; nothing that starts or stops the service has.
  expect(launchctlCalls(w).filter((call) => call[1] !== 'print')).toEqual([])
  expect(existsSync(join(w.dataDir, 'install.json'))).toBe(false)
})

test('the install an update started runs under that update\'s lock', async () => {
  const w = both()
  mkdirSync(w.dataDir, { recursive: true })
  acquireUpdateLock(w.dataDir, { pid: 4242, alive: () => true })
  expect(await install(w.env, { ...YES, lock: { alive: () => true, parentPid: 4242 } })).toBe(EXIT_OK)
  // The update's lock is its own to release.
  expect(updateLockHolder(w.dataDir, () => true)).toBe(4242)
})

test('install holds the lock while it runs and lets it go after, and a dry run takes none', async () => {
  const w = both()
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(existsSync(join(w.dataDir, UPDATE_LOCK_FILE))).toBe(false)
  acquireUpdateLock(w.dataDir, { pid: 4242, alive: () => true })
  expect(await install(w.env, { ...YES, dryRun: true, lock: { alive: () => true, parentPid: 1 } })).toBe(EXIT_OK)
})

test('a first install takes the lock once its folder exists, and the folder is owner-only', () => {
  const w = both()
  const dataDir = join(w.root, 'fresh-install')
  expect(existsSync(dataDir)).toBe(false)
  const lock = takeInstallLock({ ...w.env, dataDir }, YES)
  expect(lock).not.toBe('blocked')
  expect(updateLockHolder(dataDir)).toBe(process.pid)
  if (process.platform !== 'win32') expect(statSync(dataDir).mode & 0o777).toBe(0o700)
  if (lock !== 'blocked') lock.release()
  expect(existsSync(join(dataDir, UPDATE_LOCK_FILE))).toBe(false)
})

test('an update refuses to start while an install holds the lock', async () => {
  const w = both()
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  let during = null as number | null
  // The settings PUT happens mid-install; by then the lock is held.
  const realFetch = w.env.fetch
  w.env = { ...w.env, fetch: async (url, init) => {
    if (during === null) during = updateLockHolder(w.dataDir)
    return realFetch(url, init)
  } }
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(during).toBe(process.pid)
})

test('install records --updates and --beta, and a later plain run keeps them', async () => {
  const w = both()
  const record = (): unknown => JSON.parse(readFileSync(join(w.dataDir, 'install.json'), 'utf8'))
  expect(await install(w.env, { ...YES, updates: 'notify', beta: true })).toBe(EXIT_OK)
  expect(record()).toMatchObject({ updates: 'notify', updateCheck: true, autoUpdate: false, beta: true })
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(record()).toMatchObject({ updates: 'notify', beta: true })
  expect(await install(w.env, { ...YES, beta: false })).toBe(EXIT_OK)
  expect(record()).not.toHaveProperty('beta')
})

test('installing a prerelease turns the beta channel on, unless --no-beta is given', async () => {
  const w = both()
  const record = (): unknown => JSON.parse(readFileSync(join(w.dataDir, 'install.json'), 'utf8'))
  expect(await install(w.env, { ...YES, releaseVersion: '0.6.0-beta.1' })).toBe(EXIT_OK)
  expect(record()).toMatchObject({ beta: true })
  expect(await install(w.env, { ...YES, releaseVersion: '0.6.0-beta.1', beta: false })).toBe(EXIT_OK)
  expect(record()).not.toHaveProperty('beta')
})

test('an install starts each agent\'s CLI for its version once: what the questions found is what the apply step reports', async () => {
  const w = both()
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  const asks = w.commands.filter((command) => command.argv.length === 2 && command.argv[1] === '--version').map((command) => String(command.argv[0]).split('/').at(-1))
  for (const cli of ['claude', 'opencode']) expect(asks.filter((name) => name === cli)).toHaveLength(1)
})

describe('sameSettings', () => {
  const row = { host: 'opencode', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, updatedAt: 1 }
  const input = { host: 'opencode', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true } as const

  test('a row from an old daemon, with no schedule, matches an input on schedule default', () => {
    expect(sameSettings(row as unknown as ObserverSettingsRow, { ...input, schedule: 'default' })).toBe(true)
    expect(sameSettings(row as unknown as ObserverSettingsRow, input)).toBe(true)
  })

  test('a row without a schedule differs from an input on schedule save', () => {
    expect(sameSettings(row as unknown as ObserverSettingsRow, { ...input, schedule: 'save' })).toBe(false)
  })

  test('a fallback that differs, or only its endpoint, is a change; an input naming none is not', () => {
    const fallback = { provider: 'openai-compatible', model: 'm', credentialRef: null, endpoint: 'http://127.0.0.1:11434/v1' } as const
    const saved = { ...row, schedule: 'default', fallback } as ObserverSettingsRow
    expect(sameSettings(saved, { ...input, fallback })).toBe(true)
    expect(sameSettings(saved, input)).toBe(true)
    expect(sameSettings(saved, { ...input, fallback: null })).toBe(false)
    expect(sameSettings(saved, { ...input, fallback: { ...fallback, endpoint: 'http://127.0.0.1:1234/v1' } })).toBe(false)
    expect(sameSettings(row as unknown as ObserverSettingsRow, { ...input, fallback: null })).toBe(true)
  })

  test('a main endpoint that differs is a change', () => {
    const saved = { ...row, provider: 'openai-compatible', schedule: 'default', endpoint: 'http://127.0.0.1:11434/v1' } as ObserverSettingsRow
    const local = { ...input, provider: 'openai-compatible', endpoint: 'http://127.0.0.1:11434/v1' } as const
    expect(sameSettings(saved, local)).toBe(true)
    expect(sameSettings(saved, { ...local, endpoint: 'http://127.0.0.1:1234/v1' })).toBe(false)
  })
})

test('a claude-cli token given to an unchanged saved observer or fallback is followed by its PUT, which ends the login wait', async () => {
  const claude = { provider: 'claude-cli', model: 'haiku', credentialRef: null } as const
  const w = both({ opencodeVersion: null, stdin: 'sk-ant-oat01-FAKE' })
  expect(await install(w.env, { ...YES, flags: [{ host: 'claude-code', provider: 'openrouter', model: 'openrouter/auto' }], fallbacks: [{ host: 'claude-code', fallback: claude }] })).toBe(EXIT_OK)
  w.out.length = 0
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(settingsPuts(w)).toEqual([])
  expect(await install(w.env, { ...YES, observerTokenStdin: true })).toBe(EXIT_OK)
  expect(settingsPuts(w)).toHaveLength(1)
})

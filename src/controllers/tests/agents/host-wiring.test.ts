import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readHostVersions, recordedHostVersion } from '../../../plugins/adapters/host-version'
import type { EmbeddedAssets } from '../../../system/runtime/embedded'
import { installPaths } from '../../../resources/install-plan/env'
import { cmdCommand, powershellCommand } from '../../../resources/install-plan/hook-shell'
import { CODEX_HOOK_SPEC, CURSOR_HOOK_SPEC, mergeHostHooks } from '../../../plugins/agents/families/host-hooks'
import { jsonHookItem } from '../../../plugins/agents/families/json-hooks'
import { CODEX_TRUST_NOTE, hostHookInstallActions, hostHookUninstallActions, hostWiringLine, hostWiringState, opencodeInstallActions } from '../../../plugins/agents/host-wiring'
import { EXIT_OK, install } from '../../install/install'
import { inspectShim, pluginFileContent, shimContent } from '../../install/opencode-shim'
import { runPlan } from '../../install/plan'
import { status } from '../../install/status'
import { entryCommand } from '../../../resources/install-plan/entry'
import { BUN, type FakeWorld, YES, createWorld, snapshotTree } from '../install/test-support'
import { uninstall } from '../../install/uninstall'
import { posixOnly } from '../../../../test/platform-guards'

let world: FakeWorld | null = null
afterEach(async () => {
  await world?.cleanup()
  world = null
})

const FOREIGN_CURSOR = { command: "/bin/sh '/Users/dev/.other/cursor-hook.sh'", timeout: 10 }
const CURSOR_FILE = { hooks: { beforeSubmitPrompt: [FOREIGN_CURSOR], stop: [FOREIGN_CURSOR], afterAgentResponse: [FOREIGN_CURSOR] }, version: 1 }
const CODEX_FILE = { hooks: {} }

/** A home that already has the files another tool left in ~/.codex and ~/.cursor. */
function seedForeignFiles(w: FakeWorld): void {
  const paths = installPaths(w.env)
  mkdirSync(paths.codexDir, { recursive: true })
  mkdirSync(paths.cursorDir, { recursive: true })
  writeFileSync(paths.codexHooks, `${JSON.stringify(CODEX_FILE, null, 2)}\n`)
  writeFileSync(paths.cursorHooks, `${JSON.stringify(CURSOR_FILE, null, 2)}\n`)
}

/** Cursor.app with an XML Info.plist, as a detected-by-app host. */
function seedCursorApp(w: FakeWorld, version: string): string {
  const contents = join(w.root, 'Applications', 'Cursor.app', 'Contents')
  mkdirSync(contents, { recursive: true })
  const plist = join(contents, 'Info.plist')
  writeFileSync(plist, `<plist><dict><key>CFBundleShortVersionString</key>\n<string>${version}</string></dict></plist>\n`)
  return plist
}

test('hosts not detected: install, status and uninstall never touch ~/.codex or ~/.cursor', async () => {
  const w = createWorld({ claudeVersion: '2.1.310 (Claude Code)', opencodeVersion: 'opencode v2.1.4', keychainRefs: ['openrouter'] })
  world = w
  seedForeignFiles(w)
  const paths = installPaths(w.env)
  const before = { codex: snapshotTree(paths.codexDir), cursor: snapshotTree(paths.cursorDir) }
  expect(await install(w.env, { ...YES, dryRun: true })).toBe(EXIT_OK)
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(await status(w.env)).toBe(EXIT_OK)
  expect(await uninstall(w.env, { dryRun: false, removeCredentials: false })).toBe(EXIT_OK)
  expect({ codex: snapshotTree(paths.codexDir), cursor: snapshotTree(paths.cursorDir) }).toEqual(before)
  // Absent agents fold into one line per command, never a line each.
  expect(w.out.filter((line) => line.startsWith('not found: codex, cursor,'))).toHaveLength(2)
  expect(w.out.filter((line) => line.startsWith('  not found: codex, cursor,'))).toHaveLength(1)
  expect(w.out.some((line) => line.includes(paths.codexHooks) && line.includes('write'))).toBe(false)
})

test('detected Codex (CLI) and Cursor (app): wired with backups, foreign entries kept, idempotent, removed cleanly', async () => {
  const w = createWorld({ codexVersion: 'codex-cli 0.120.0', keychainRefs: ['openrouter'] })
  world = w
  seedForeignFiles(w)
  seedCursorApp(w, '2.4.21')
  const paths = installPaths(w.env)
  expect(await install(w.env, YES)).toBe(EXIT_OK)

  const codex = JSON.parse(readFileSync(paths.codexHooks, 'utf8')) as { hooks: Record<string, unknown[]> }
  for (const event of CODEX_HOOK_SPEC.events) expect(codex.hooks[event]).toEqual([jsonHookItem(CODEX_HOOK_SPEC, event, { entry: entryCommand(w.env.mode, 'hook', w.dataDir, 'codex') })])
  const cursor = JSON.parse(readFileSync(paths.cursorHooks, 'utf8')) as { version: number; hooks: Record<string, unknown[]> }
  expect(cursor.version).toBe(1)
  expect(cursor.hooks.beforeSubmitPrompt).toEqual([FOREIGN_CURSOR, jsonHookItem(CURSOR_HOOK_SPEC, 'beforeSubmitPrompt', { entry: entryCommand(w.env.mode, 'hook', w.dataDir, 'cursor') })])
  expect(cursor.hooks.sessionStart).toEqual([jsonHookItem(CURSOR_HOOK_SPEC, 'sessionStart', { entry: entryCommand(w.env.mode, 'hook', w.dataDir, 'cursor') })])
  expect(readdirSync(paths.codexDir).filter((name) => name.includes('.kinfold-backup-'))).toHaveLength(1)
  expect(readdirSync(paths.cursorDir).filter((name) => name.includes('.kinfold-backup-'))).toHaveLength(1)
  expect(w.out).toContain(CODEX_TRUST_NOTE)
  expect(w.out).toContain('observer codex: openrouter/openrouter/auto (default); keychain entry openrouter present; check ok')
  expect(w.out).toContain('observer cursor: openrouter/openrouter/auto (default); keychain entry openrouter present; check ok')

  w.out.length = 0
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(w.out).toContain(`codex: hooks already wired in ${paths.codexHooks}`)
  expect(w.out).toContain(`cursor: hooks already wired in ${paths.cursorHooks}`)

  w.out.length = 0
  expect(await status(w.env)).toBe(EXIT_OK)
  expect(w.out).toContain(`  codex: detected codex-cli 0.120.0; wired: yes in ${paths.codexHooks}; MCP yes in ${join(paths.codexDir, 'config.toml')}; captures, context at start and on each prompt, search`)
  expect(w.out).toContain(`  cursor: detected 2.4.21; wired: yes in ${paths.cursorHooks}; MCP yes in ${join(paths.cursorDir, 'mcp.json')}; captures, context at start, search (update news shows in kinfold status, the dashboard and kinfold watch, not in the agent)`)

  expect(await uninstall(w.env, { dryRun: false, removeCredentials: false })).toBe(EXIT_OK)
  expect(JSON.parse(readFileSync(paths.codexHooks, 'utf8'))).toEqual(CODEX_FILE)
  expect(JSON.parse(readFileSync(paths.cursorHooks, 'utf8'))).toEqual(CURSOR_FILE)
})

test('an unparseable Cursor hooks.json skips the Cursor hooks and stays untouched', async () => {
  const w = createWorld({ cursorVersion: '2.4.21', keychainRefs: ['openrouter'] })
  world = w
  const paths = installPaths(w.env)
  mkdirSync(paths.cursorDir, { recursive: true })
  writeFileSync(paths.cursorHooks, '{ not json')
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(w.out).toContain(`cursor: hooks skipped; ${paths.cursorHooks} is not valid JSON; leaving it untouched`)
  expect(readFileSync(paths.cursorHooks, 'utf8')).toBe('{ not json')
  expect(readdirSync(paths.cursorDir).sort()).toEqual(['hooks.json', 'mcp.json'])
})

posixOnly('POSIX paths')('host_version is recorded for all four hosts, pinned to the binary or app, and a re-run writes nothing', async () => {
  const bin = 'bin'
  const w = createWorld({ claudeVersion: '2.1.310 (Claude Code)', opencodeVersion: 'opencode v2.1.4', codexVersion: 'codex-cli 0.120.0', keychainRefs: ['openrouter'] })
  world = w
  const binDir = join(w.root, bin)
  mkdirSync(binDir)
  for (const name of ['claude', 'codex']) writeFileSync(join(binDir, name), '#!/bin/sh\n')
  const original = w.env.run
  w.env.run = async (request) => {
    const name = request.argv[1] ?? ''
    return request.argv[0] === '/usr/bin/which' && ['claude', 'codex'].includes(name) ? { exitCode: 0, stdout: `${join(binDir, name)}\n` } : original(request)
  }
  const plist = seedCursorApp(w, '2.4.21')
  expect(await install(w.env, YES)).toBe(EXIT_OK)

  const records = readHostVersions(w.dataDir)
  expect(Object.fromEntries(Object.entries(records).map(([host, record]) => [host, record.version]))).toEqual({
    'claude-code': '2.1.310', opencode: '2.1.4', codex: '0.120.0', cursor: '2.4.21',
  })
  expect(records.codex?.binary?.path).toBe(join(binDir, 'codex'))
  expect(records.cursor?.binary?.path).toBe(plist)
  expect(records.opencode?.binary).toBeNull()
  for (const host of ['claude-code', 'opencode', 'codex', 'cursor']) expect(recordedHostVersion(w.dataDir, host, w.env.now())).toBe(records[host]?.version)

  w.out.length = 0
  expect(await install(w.env, YES)).toBe(EXIT_OK)
  expect(w.out.some((line) => line.includes('record host_version'))).toBe(false)
  expect(existsSync(installPaths(w.env).hostVersionsFile)).toBe(true)
})

const BUNDLE = [
  '// @bun',
  'var plugin_default = { id: "kinfold", setup() {} };',
  'export { plugin_default as default };',
  '',
].join('\n')

function fakeAssets(bundle: string): EmbeddedAssets {
  return {
    sqlite3mc: { bytes: async () => new Uint8Array(), sha256: 'sqlite3mc-sha', sourceSha256: 'source-sha' },
    vec0: { bytes: async () => new Uint8Array(), sha256: 'vec0-sha' },
    dashboardFile: () => null, dashboardNames: () => [],
    opencodePlugin: async () => bundle,
    kiloPlugin: async () => bundle,
  }
}

test('program mode replaces a checkout shim with the bundle it carries, then plans nothing', async () => {
  const w = createWorld({ opencodeVersion: 'opencode v2.1.4' })
  world = w
  w.env.mode = { kind: 'program', binPath: join(w.dataDir, 'bin', 'kinfold') }
  const paths = installPaths(w.env)
  mkdirSync(paths.opencodePluginsDir, { recursive: true })
  writeFileSync(paths.opencodePlugin, shimContent('/old/checkout/src/plugins/plugins/opencode.ts', w.dataDir))

  await runPlan(w.env, await opencodeInstallActions(w.env, fakeAssets(BUNDLE)), false)
  const text = readFileSync(paths.opencodePlugin, 'utf8')
  expect(text.split('\n')[0]).toStartWith('// kinfold: ')
  expect(text).toContain(`const KINFOLD_DATA_DIR = ${JSON.stringify(w.dataDir)};`)
  expect(text.endsWith(BUNDLE)).toBe(true)
  expect(w.out.some((line) => line.includes('replacing a stale plugin path'))).toBe(true)

  w.out.length = 0
  expect(await opencodeInstallActions(w.env, fakeAssets(BUNDLE))).toEqual([])
  expect(w.out).toContain(`opencode: plugin already in ${paths.opencodePlugin}`)
})

test('program mode upgrades an existing bundle whose bytes or data folder changed', async () => {
  const w = createWorld({ opencodeVersion: 'opencode v2.1.4' })
  world = w
  const mode = { kind: 'program', binPath: join(w.dataDir, 'bin', 'kinfold') } as const
  w.env.mode = mode
  const paths = installPaths(w.env)
  mkdirSync(paths.opencodePluginsDir, { recursive: true })
  writeFileSync(paths.opencodePlugin, pluginFileContent(mode, join(w.root, 'old-data'), BUNDLE))

  const NEXT_BUNDLE = [
    '// @bun',
    'var plugin_default = { id: "kinfold", setup() { return 2 } };',
    'export { plugin_default as default };',
    '',
  ].join('\n')
  await runPlan(w.env, await opencodeInstallActions(w.env, fakeAssets(NEXT_BUNDLE)), false)
  const text = readFileSync(paths.opencodePlugin, 'utf8')
  expect(text.split('\n')[0]).toStartWith('// kinfold: ')
  expect(text).toContain(`const KINFOLD_DATA_DIR = ${JSON.stringify(w.dataDir)};`)
  expect(text).not.toContain('old-data')
  expect(text).toContain('setup() { return 2 }')
  expect(text).not.toContain('setup() {};')
  expect(inspectShim(text, { pluginEntry: paths.pluginEntry, dataDir: w.dataDir })).toBe('yes')
})

test('program mode refuses to write a plugin when the build carries none, and leaves the old file alone', async () => {
  const w = createWorld({ opencodeVersion: 'opencode v2.1.4' })
  world = w
  w.env.mode = { kind: 'program', binPath: join(w.dataDir, 'bin', 'kinfold') }
  const paths = installPaths(w.env)
  const before = shimContent(paths.pluginEntry, w.dataDir)
  mkdirSync(paths.opencodePluginsDir, { recursive: true })
  writeFileSync(paths.opencodePlugin, before)
  await expect(opencodeInstallActions(w.env, null)).rejects.toThrow('this build carries no OpenCode plugin')
  expect(readFileSync(paths.opencodePlugin, 'utf8')).toBe(before)
})

test('on Windows, Codex gets the cmd form and Cursor the PowerShell form, and an older POSIX string is replaced', () => {
  const w = createWorld({ platform: 'win32' })
  world = w
  const paths = installPaths(w.env)
  const expected = {
    codex: cmdCommand(entryCommand(w.env.mode, 'hook', w.env.dataDir, 'codex')),
    cursor: powershellCommand(entryCommand(w.env.mode, 'hook', w.env.dataDir, 'cursor')),
  }
  const files = { codex: paths.codexHooks, cursor: paths.cursorHooks } as const
  const specs = { codex: CODEX_HOOK_SPEC, cursor: CURSOR_HOOK_SPEC } as const
  for (const host of ['codex', 'cursor'] as const) {
    // What an install before this form wrote: the POSIX string.
    const old = mergeHostHooks(specs[host], {}, { entry: entryCommand(w.env.mode, 'hook', w.env.dataDir, host) }).settings
    mkdirSync(join(files[host], '..'), { recursive: true })
    writeFileSync(files[host], `${JSON.stringify(old, null, 2)}\n`)
    expect(hostWiringState(w.env, host)).toBe('stale')
    const actions = hostHookInstallActions(w.env, host)
    const write = actions.find((action) => action.kind === 'write')
    expect(write?.kind === 'write' ? write.summary : '').toStartWith('replace Kinfold hooks for ')
    const json = JSON.parse(write?.kind === 'write' ? write.content : '{}')
    const stop = host === 'codex' ? json.hooks.Stop[0].hooks[0] : json.hooks.stop[0]
    expect(stop.command).toBe(expected[host])
    expect(json.hooks[host === 'codex' ? 'Stop' : 'stop']).toHaveLength(1)
    writeFileSync(files[host], write?.kind === 'write' ? write.content : '')
    expect(hostWiringState(w.env, host)).toBe('yes')
    expect(hostWiringLine(w.env, host)).toStartWith('yes in ')
    expect(hostHookInstallActions(w.env, host)).toEqual([])
    expect(hostHookUninstallActions(w.env, host).map((action) => action.kind)).toEqual(['remove'])
  }
})

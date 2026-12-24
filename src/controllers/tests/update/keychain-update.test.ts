import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { installedProgramPath } from '../../../resources/install-plan/entry'
import type { InstallRecord } from '../../../resources/install-plan/setup/record'
import { readInstallRecord } from '../../../resources/install-plan/setup/record'
import { credentialProviderOf } from '../../../resources/secrets/key-store'
import { createKeychainStore } from '../../../resources/secrets/stores/keychain'
import { type FakeKeychain, fakeKeychainApi, itemKey } from '../../../resources/tests/secrets/stores/fake-keychain.test-support'
import { allowsKeychainDialogs, turnsKeychainDialogsOff } from '../../cli/kinfold'
import { keychainApprovalNeeded } from '../../daemon/main'
import { updateRouteHandlers } from '../../daemon/update-routes'
import { PROGRAM_CHANGED, programChangedLines } from '../../install/keychain-lock'
import { applyAction } from '../../install/plan'
import { installRecordAction } from '../../../resources/install-plan/setup/record'
import { releaseAssetName } from '../../install/self-install'
import { QUIET_MS, autoUpdateDecision, runAutoUpdateTick } from '../../update/auto'
import { readAutoState } from '../../update/auto-state'
import { LATEST_RELEASE_URL } from '../../update/check'
import { APPROVE_COMMAND, NEEDS_TERMINAL, approvalNotice, runKeychainApprove } from '../../update/keychain-approve'
import { pendingNotice, userMessage } from '../../update/notice'
import { type UpdateState, writeUpdateState } from '../../update/state'
import { programUrl, runUpdate } from '../../update/update'
import { TEST_RELEASE_KEYS, testSignature } from './signed-release'
import { type FakeService, type FakeWorld, createWorld, fakeService } from '../install/test-support'

const ARCH = 'arm64'
const ASSET = releaseAssetName('darwin', ARCH)!
const NEW_PROGRAM = 'kinfold program v0.2.0\n'
const OLD_PROGRAM = 'kinfold program v0.1.0\n'
const SUMS_URL = 'https://github.com/yahyafakhroji/kinfold/releases/download/v0.2.0/SHA256SUMS'
const LOCKED = ['hmac-master', 'hmac-legacy', 'db-key', 'openrouter']

let world: FakeWorld | null = null
const dirs: string[] = []
afterEach(async () => {
  await world?.cleanup()
  world = null
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')

/** A Mac program install of 0.1.0 with `locked` items locked to it; fetch answers the 0.2.0 release only. */
function macUpdateWorld(locked: readonly string[] = LOCKED, version = '0.2.0'): { w: FakeWorld; binPath: string; service: FakeService; keychain: FakeKeychain } {
  const w = createWorld()
  world = w
  const binPath = installedProgramPath(w.dataDir, 'darwin')
  mkdirSync(dirname(binPath), { recursive: true, mode: 0o700 })
  writeFileSync(binPath, OLD_PROGRAM, { mode: 0o755 })
  const keychain = fakeKeychainApi()
  for (const account of locked) keychain.items.set(itemKey('kinfold', account), { value: `${account}-value`, locked: true })
  // An item still written the old way needs no approval: install moves it without a dialog.
  keychain.items.set(itemKey('kinfold', 'claude-oauth-token'), { value: 'token', locked: false })
  const service = fakeService()
  const answers: Record<string, () => Response> = {
    [LATEST_RELEASE_URL]: () => new Response(JSON.stringify({ tag_name: `v${version}`, draft: false, prerelease: false })),
    [SUMS_URL.replace('v0.2.0', `v${version}`)]: () => new Response(`${sha(NEW_PROGRAM)}  ${ASSET}\n`),
    [`${SUMS_URL.replace('v0.2.0', `v${version}`)}.sig`]: () => new Response(testSignature(version, `${sha(NEW_PROGRAM)}  ${ASSET}\n`)),
    [programUrl(version, ASSET)]: () => new Response(NEW_PROGRAM),
  }
  w.env = {
    ...w.env,
    arch: ARCH,
    releaseKeys: TEST_RELEASE_KEYS,
    mode: { kind: 'program', binPath },
    service,
    keychain: keychain.api,
    envVars: { PATH: '/usr/bin', HOME: w.home },
    fetch: async (url) => {
      const answer = answers[url]
      if (answer === undefined) throw new TypeError('connection refused (test world)')
      return answer()
    },
  }
  return { w, binPath, service, keychain }
}

test('update collects every approval from the downloaded program before it stops or replaces anything', async () => {
  const { w, binPath, service } = macUpdateWorld()
  const order: string[] = []
  let approved: { program: string; dataDir: string; accounts: readonly string[] } | null = null
  const code = await runUpdate(w.env, { dryRun: false }, {
    version: '0.1.0',
    approveKeychain: async (program, dataDir, accounts) => {
      order.push(`approve (service calls so far: ${service.calls.length})`)
      expect(readFileSync(program, 'utf8')).toBe(NEW_PROGRAM)
      approved = { program, dataDir, accounts }
      return 0
    },
    runProgram: async () => (order.push('install --yes'), 0),
  })
  expect(code).toBe(0)
  expect(order).toEqual(['approve (service calls so far: 0)', 'install --yes'])
  expect(approved!.dataDir).toBe(w.dataDir)
  expect(dirname(approved!.program)).toBe(dirname(binPath))
  expect([...approved!.accounts].sort()).toEqual([...LOCKED].sort())
  expect(w.out).toContain(`kinfold update: ${approvalNotice(LOCKED.length)}`)
  expect(approvalNotice(7)).toBe("macOS will ask for your password at least once for each of Kinfold's 7 keychain items, and may ask again while the new version locks them; choose Always Allow each time")
  expect(approvalNotice(1)).toContain("at least once for Kinfold's keychain item, and may ask again while the new version locks it")
})

test('a cancelled dialog on the third item stops the update: nothing stopped, nothing replaced', async () => {
  const { w, binPath, service } = macUpdateWorld()
  // The new program's view: it is not trusted yet, and the person cancels the third dialog.
  const newProgram = fakeKeychainApi()
  const read: string[] = []
  let ran = false
  const code = await runUpdate(w.env, { dryRun: false }, {
    version: '0.1.0',
    approveKeychain: async (_program, _dataDir, accounts) => {
      accounts.forEach((account, index) => {
        newProgram.items.set(itemKey('kinfold', account), { value: 'v', locked: true })
        if (index === 2) newProgram.needsApproval.add(itemKey('kinfold', account))
      })
      const exit = runKeychainApprove(accounts, newProgram.api, () => {})
      read.push(...newProgram.calls.filter((call) => call.startsWith('find')))
      return exit
    },
    runProgram: async () => ((ran = true), 0),
  })
  expect(code).toBe(1)
  expect(read).toHaveLength(3)
  expect(ran).toBe(false)
  expect(service.calls).toEqual([])
  expect(readFileSync(binPath, 'utf8')).toBe(OLD_PROGRAM)
  expect(readdirSync(dirname(binPath)).filter((name) => name.startsWith('.kinfold-update-'))).toEqual([])
  expect(w.out.at(-1)).toBe('kinfold update: nothing changed; Kinfold 0.1.0 is still installed')
})

test('with nothing locked yet, or off macOS, update asks for no approval', async () => {
  const { w } = macUpdateWorld([])
  let asked = false
  expect(await runUpdate(w.env, { dryRun: false }, { version: '0.1.0', approveKeychain: async () => ((asked = true), 0), runProgram: async () => 0 })).toBe(0)
  expect(asked).toBe(false)
  world = null
  await w.cleanup()
  const linux = macUpdateWorld()
  linux.w.env = { ...linux.w.env, platform: 'linux' }
  expect(await runUpdate(linux.w.env, { dryRun: true }, { version: '0.1.0' })).toBe(0)
  expect(linux.w.out.join('\n')).not.toContain(APPROVE_COMMAND)
})

test('the dry run lists the approval step with the items it reads', async () => {
  const { w } = macUpdateWorld(['db-key'])
  expect(await runUpdate(w.env, { dryRun: true }, { version: '0.1.0' })).toBe(0)
  expect(w.out.find((line) => line.includes(APPROVE_COMMAND))).toContain(`${APPROVE_COMMAND} db-key: ${approvalNotice(1)}; a cancel stops here with nothing changed`)
})

test('an automatic or dashboard run on a Mac with locked items installs nothing and says to use a terminal', async () => {
  const { w } = macUpdateWorld(LOCKED, '0.1.1')
  let ran = false
  expect(await runUpdate(w.env, { dryRun: false, auto: true }, { version: '0.1.0', runProgram: async () => ((ran = true), 0), approveKeychain: async () => 0 })).toBe(1)
  expect(ran).toBe(false)
  expect(readAutoState(w.dataDir).failure?.reason).toBe(`${NEEDS_TERMINAL}; nothing was changed`)
})

test('the new program reads each item with dialogs on, skips a missing one and refuses a bad name', () => {
  const keychain = fakeKeychainApi()
  keychain.items.set(itemKey('kinfold', 'db-key'), { value: 'k', locked: true })
  expect(runKeychainApprove(['db-key', 'hmac-master'], keychain.api, () => {})).toBe(0)
  expect(keychain.interaction).toEqual([true])
  const out: string[] = []
  expect(runKeychainApprove(['Bad Name'], keychain.api, (line) => out.push(line))).toBe(1)
  expect(out).toEqual(['kinfold update: "Bad Name" is not a keychain item name; nothing was read'])
})

const RECORD: InstallRecord = { channel: 'curl', updateCheck: true, autoUpdate: true, autoUpdateIntro: false, agentHomes: {}, firstInstalledAt: 1 }
const NOW = 1_792_900_000_000
const found = (latestVersion: string): UpdateState => ({ lastAttemptAt: NOW - 3_600_000, latestVersion, checkedAt: NOW - 3_600_000, notified: {} })

test('on a Mac with locked items a patch waits for a terminal, and the notice says so; elsewhere it installs as before', () => {
  const base = { running: '0.2.0', record: RECORD, env: {}, state: found('0.2.1'), auto: { attempt: null, failure: null, updated: null }, now: NOW, lastEventAt: NOW - QUIET_MS, lockHolder: null }
  expect(autoUpdateDecision({ ...base, needsTerminal: () => true })).toEqual({ apply: false, reason: 'needs-terminal' })
  expect(autoUpdateDecision({ ...base, needsTerminal: () => false })).toEqual({ apply: true, version: '0.2.1' })
  expect(autoUpdateDecision(base)).toEqual({ apply: true, version: '0.2.1' })

  const dir = mkdtempSync(join(tmpdir(), 'kinfold-needs-terminal-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'install.json'), JSON.stringify(RECORD))
  writeUpdateState(dir, found('0.2.1'))
  const logs: string[] = []
  const spawned: string[][] = []
  const deps = {
    dataDir: dir, version: '0.2.0', program: '/data/bin/kinfold', os: 'macos' as const, now: () => NOW, envVars: () => ({}),
    log: (line: string) => logs.push(line), lastEventAt: () => NOW - QUIET_MS, spawn: (argv: string[]) => (spawned.push(argv), 1), exists: () => false,
    needsTerminal: () => true,
  }
  expect(runAutoUpdateTick(deps)).toBe('needs-terminal')
  expect(runAutoUpdateTick(deps)).toBe('needs-terminal')
  expect(spawned).toEqual([])
  expect(logs).toEqual([`auto-update to 0.2.1 waits: ${NEEDS_TERMINAL}`])
  const auto = readAutoState(dir)
  expect(auto.failure).toEqual({ version: '0.2.1', at: NOW, reason: NEEDS_TERMINAL, blocked: true, running: '0.2.0' })
  const notice = pendingNotice(found('0.2.1'), RECORD, '0.2.0', {}, { auto, now: NOW })
  expect(notice).toMatchObject({ version: '0.2.1', terminal: true })
  expect(userMessage(notice!)).toBe('Kinfold 0.2.1 is available. Run `kinfold update` in a terminal.')
})

test("the dashboard's Install button answers 409 on a Mac with locked items", () => {
  const dir = mkdtempSync(join(tmpdir(), 'kinfold-routes-'))
  dirs.push(dir)
  const spawned: string[][] = []
  const handlers = updateRouteHandlers({
    dataDir: dir, version: '0.5.0', platform: 'darwin', envVars: () => ({}), now: () => 1, log: () => {}, storeBusy: () => null,
    program: { path: '/data/bin/kinfold', os: 'macos' }, spawn: (argv) => (spawned.push(argv), 1), needsTerminal: () => true,
  })
  expect(handlers.install('0.5.1')).toEqual({ status: 409, body: { error: NEEDS_TERMINAL } })
  expect(spawned).toEqual([])
})

test('a daemon whose key needs approval names it instead of starting on it', () => {
  const keychain = fakeKeychainApi()
  keychain.items.set(itemKey('kinfold', 'db-key'), { value: 'k'.repeat(64), locked: true })
  const credentials = credentialProviderOf(createKeychainStore(keychain.api, () => ({ exitCode: 44, stdout: '' })))
  expect(keychainApprovalNeeded(credentials)).toBeNull()
  keychain.needsApproval.add(itemKey('kinfold', 'db-key'))
  expect(keychainApprovalNeeded(credentials)).toBe('db-key')
  // Any other failure is the daemon's existing path, not this one.
  expect(keychainApprovalNeeded({ get: () => { throw new Error('keychain lookup failed (code -25291)') } })).toBeNull()
})

test('install records the program hash, and status warns once the program changes outside kinfold update', async () => {
  const { w, binPath } = macUpdateWorld([])
  await applyAction(w.env, installRecordAction(w.dataDir, RECORD))
  expect(readInstallRecord(w.dataDir)?.programSha256).toBe(sha(OLD_PROGRAM))
  expect(await programChangedLines(w.env)).toEqual([])
  writeFileSync(binPath, 'someone else\n')
  expect(await programChangedLines(w.env)).toEqual([PROGRAM_CHANGED])
  expect(PROGRAM_CHANGED).toBe('warning: the Kinfold program changed outside kinfold update; if you did not update, do not approve keychain dialogs')
  expect(await programChangedLines({ ...w.env, platform: 'linux' })).toEqual([])
})

test('only the commands a person runs to install, update or work on the key may show a keychain dialog', () => {
  for (const argv of [[], ['install'], ['update'], ['--data-dir', '/d', 'update'], ['key', 'show-recovery'], ['encrypt'], ['decrypt'], ['rekey'], ['uninstall'], [APPROVE_COMMAND, 'db-key']]) {
    expect(allowsKeychainDialogs(argv)).toBe(true)
  }
  for (const argv of [['daemon'], ['hook', 'session-start'], ['mcp'], ['observe'], ['status'], ['update', '--auto'], ['update', '--staged', '0.2.1'], ['update', '--staged=0.2.1'], ['dashboard'], ['search', 'x']]) {
    expect(allowsKeychainDialogs(argv)).toBe(false)
  }
})

test('dialogs are turned off for every command that must not show one, except a hook, which reads no keychain', () => {
  for (const argv of [['daemon'], ['mcp'], ['observe'], ['status'], ['update', '--auto'], ['update', '--staged', '0.2.1'], ['dashboard'], ['backup'], ['search', 'x'], ['hooks'], ['status', 'hook'], ['--data-dir', 'relative', 'hook']]) {
    expect(turnsKeychainDialogsOff(argv)).toBe(true)
  }
  for (const argv of [['hook'], ['hook', '--host', 'codex'], ['--data-dir', '/d', 'hook'], ['hook', '--data-dir=/d'], [], ['install'], ['update'], ['key', 'show-recovery']]) {
    expect(turnsKeychainDialogsOff(argv)).toBe(false)
  }
})

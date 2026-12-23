import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { PlatformInfo } from '../../../system/platform/platform'
import { readMaster } from '../../../resources/secrets/hmac-keys'
import type { KeyStoreDeps } from '../../../resources/secrets/key-store'
import { KEY_STORE_FILE, recordUnreadableMessage } from '../../../resources/secrets/key-store-record'
import { type SecurityInvocation, securityCliApi } from '../../../resources/secrets/stores/keychain'
import { openStoreFile } from '../../../resources/sqlite/open'
import { SqliteError } from '../../../resources/sqlite/types'
import { loadMarkerKey } from '../../../resources/store/hmac-key'
import { envName } from '../../../system/env-names'
import { autoUpdateProgram, fileSink, runDaemon } from '../../daemon/main'
import { daemonSecrets } from '../../../resources/observer/daemon-secrets'
import { posixOnly } from '../../../../test/platform-guards'

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kinfold-daemon-secrets-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const MACOS: PlatformInfo = { os: 'macos', wsl: false, node: 'darwin' }

/** A Keychain whose every `security` call fails, as a locked or broken one does. */
function brokenKeychain(calls: SecurityInvocation[]): KeyStoreDeps {
  const security = (invocation: SecurityInvocation) => {
    calls.push(invocation)
    return { exitCode: 51, stdout: '' }
  }
  return {
    platform: MACOS,
    homeDir: dir,
    dataDir: dir,
    envVars: {},
    keychain: securityCliApi(security),
    security,
  }
}

test('the daemon refuses an unreadable record before it opens memory.db', () => {
  const path = join(dir, KEY_STORE_FILE)
  writeFileSync(path, '{"store":"keychain",')
  const calls: SecurityInvocation[] = []
  expect(() => daemonSecrets(dir, brokenKeychain(calls))).toThrow(recordUnreadableMessage(path))
  expect(calls).toEqual([])
  expect(existsSync(join(dir, 'memory.db'))).toBe(false)
  expect(existsSync(join(dir, 'hmac.key'))).toBe(false)
  expect(existsSync(join(dir, 'hmac.d'))).toBe(false)
})

test('a store that cannot be read never leads to a new key', () => {
  writeFileSync(join(dir, KEY_STORE_FILE), '{"store":"keychain","chosenAt":1}')
  const calls: SecurityInvocation[] = []
  const { credentials, dbKeys } = daemonSecrets(dir, brokenKeychain(calls))
  const dbPath = join(dir, 'memory.db')
  let thrown: unknown
  try {
    openStoreFile(dbPath, { create: true, keys: dbKeys })
  } catch (error: unknown) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(SqliteError)
  expect((thrown as SqliteError).kind).toBe('no_key')
  expect(existsSync(dbPath)).toBe(false)
  expect(readMaster(credentials)).toEqual({ state: 'unavailable', errorClass: 'code_51' })
  loadMarkerKey(dir, Date.now(), { mayCreateLegacy: false })
  expect(existsSync(join(dir, 'hmac.key'))).toBe(false)
  expect(readdirSync(dir)).toEqual([KEY_STORE_FILE])
  // Only reads reached the store: nothing tried to add an entry.
  expect(calls.some((call) => call.args[0] === '-i')).toBe(false)
})

const DAEMON_ENV = [envName('DATA_DIR'), envName('PORT'), 'HOME'] as const

/** Runs runDaemon in this process on a free port with a temp data folder, until `stop` sends the signal. */
async function inProcessDaemon(argv: readonly string[]): Promise<{ dataDir: string; stop: (signal: NodeJS.Signals) => Promise<void> }> {
  const saved = DAEMON_ENV.map((name) => [name, process.env[name]] as const)
  const umask = process.umask()
  const dataDir = join(dir, 'data')
  process.env[envName('DATA_DIR')] = dataDir
  process.env[envName('PORT')] = '0'
  process.env.HOME = dir
  const running = runDaemon(argv)
  const info = join(dataDir, 'daemon.json')
  for (let waited = 0; !existsSync(info); waited += 20) {
    if (waited > 10_000) throw new Error('daemon.json never appeared')
    await Bun.sleep(20)
  }
  return {
    dataDir,
    stop: async (signal) => {
      process.emit(signal)
      await running
      process.umask(umask)
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    },
  }
}

posixOnly('file modes')('a log file gets every log line at 0600, in a logs folder made for it', async () => {
  const logFile = join(dir, 'logs', 'daemon.log')
  expect(existsSync(join(dir, 'logs'))).toBe(false)
  const daemon = await inProcessDaemon(['--log-file', logFile])
  try {
    expect(statSync(logFile).mode & 0o777).toBe(0o600)
    expect(readFileSync(logFile, 'utf8')).toMatch(/listening on 127\.0\.0\.1:\d+ /)
  } finally {
    await daemon.stop('SIGTERM')
  }
  expect(readFileSync(logFile, 'utf8')).toContain('SIGTERM, shutting down')
})

test('SIGHUP stops the daemon cleanly', async () => {
  const before = process.listenerCount('SIGHUP')
  const daemon = await inProcessDaemon([])
  expect(process.listenerCount('SIGHUP')).toBe(before + 1)
  await daemon.stop('SIGHUP')
  expect(existsSync(join(daemon.dataDir, 'daemon.json'))).toBe(false)
  expect(process.listenerCount('SIGHUP')).toBe(before)
})

// Windows has no POSIX modes and needs a privilege to make a symlink.
test.skipIf(process.platform === 'win32')('a symlinked log path is refused and its target is left as it was', () => {
  const target = join(dir, 'elsewhere.txt')
  writeFileSync(target, 'keep me\n', { mode: 0o644 })
  chmodSync(target, 0o644)
  const link = join(dir, 'daemon.log')
  symlinkSync(target, link)
  expect(() => fileSink(link)).toThrow(`kinfold daemon: --log-file ${link} is a symlink; refused`)
  expect(statSync(target).mode & 0o777).toBe(0o644)
  expect(readFileSync(target, 'utf8')).toBe('keep me\n')
})

test.skipIf(process.platform === 'win32')('an existing log file at 0644 ends at 0600 and keeps its lines', () => {
  const logFile = join(dir, 'daemon.log')
  writeFileSync(logFile, 'old line\n', { mode: 0o644 })
  chmodSync(logFile, 0o644)
  const file = fileSink(logFile)
  try {
    expect(statSync(logFile).mode & 0o777).toBe(0o600)
    file.sink('new line\n')
  } finally {
    file.close()
  }
  expect(readFileSync(logFile, 'utf8')).toBe('old line\nnew line\n')
})

test('only the installed program, running from its own data folder, may update itself', () => {
  // resolve, as the function answers: on Windows a rooted path gains the drive letter.
  expect(autoUpdateProgram(true, '/home/u/.kinfold/bin/kinfold', '/home/u/.kinfold', 'linux')).toBe(resolve('/home/u/.kinfold/bin/kinfold'))
  expect(autoUpdateProgram(true, '/Users/u/.kinfold/bin/kinfold', '/Users/u/.kinfold/', 'darwin')).toBe(resolve('/Users/u/.kinfold/bin/kinfold'))
  // A checkout runs under bun, and a copy elsewhere is not the file an update replaces.
  expect(autoUpdateProgram(false, '/home/u/.kinfold/bin/kinfold', '/home/u/.kinfold', 'linux')).toBeNull()
  expect(autoUpdateProgram(true, '/usr/local/bin/kinfold', '/home/u/.kinfold', 'linux')).toBeNull()
  expect(autoUpdateProgram(true, '/home/u/.kinfold/bin/kinfold', '/home/u/other', 'linux')).toBeNull()
})

// Windows path rules come from node:path, so this runs only there.
test.skipIf(process.platform !== 'win32')('on Windows the installed program is matched whatever the case of its path', () => {
  expect(autoUpdateProgram(true, 'c:\\users\\u\\.kinfold\\BIN\\Kinfold.exe', 'C:\\Users\\u\\.kinfold', 'win32')).not.toBeNull()
})

test.skipIf(process.platform === 'win32')('a data folder reached through a symlink is still the installed program\'s own', () => {
  // process.execPath is the real path, while the service names the folder as the user typed it.
  const real = join(dir, 'real-home', '.kinfold')
  mkdirSync(join(real, 'bin'), { recursive: true })
  writeFileSync(join(real, 'bin', 'kinfold'), '')
  symlinkSync(join(dir, 'real-home'), join(dir, 'home'))
  expect(autoUpdateProgram(true, realpathSync(join(real, 'bin', 'kinfold')), join(dir, 'home', '.kinfold'), 'linux')).not.toBeNull()
  expect(autoUpdateProgram(true, join(dir, 'home', '.kinfold', 'bin', 'kinfold'), real, 'linux')).not.toBeNull()
})

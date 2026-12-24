import { afterEach, expect, test } from 'bun:test'
import { fakeTerminal } from './prompt/fake-terminal'
import { runFramed } from '../../install/prompt/frame'
import { decodeKeys } from '../../install/prompt/keys'
import { copyFileSync, existsSync, fstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { templateStore } from '../../../resources/tests/backup/store-templates.test-support'
import { seedObservation } from '../../../resources/tests/context/test-support'
import { T0, seedSession } from '../../../resources/tests/observer/test-support'
import { DB_KEY_NEXT_REF, DB_KEY_REF } from '../../../resources/secrets/credentials'
import { backupPath } from '../../../resources/sqlite/convert'
import { stagingDir } from '../../../resources/backup/restore'
import { type DbKeyStore, NO_DB_KEYS, newDbKey } from '../../../resources/sqlite/keys'
import { fileState, maintenancePath, openEncrypted, openPlain } from '../../../resources/sqlite/open'
import { decodeRecoveryCode, encodeRecoveryCode } from '../../../resources/sqlite/recovery'
import { openStore } from '../../../resources/store/db'
import { DB_FILE } from '../../../resources/store/data-dir'
import { upsertProject } from '../../../resources/store/writes'
import { type Journal, runKeyCommand } from '../../install/encrypt'
import type { InstallEnv } from '../../../resources/install-plan/env'
import { securityCliApi } from '../../../resources/secrets/stores/keychain'
import { EXIT_FAILED, EXIT_OK } from '../../install/install'
import { type FakeWorld, countingService, createWorld, fakeService, startWorldDaemon } from './test-support'
import { StubService } from '../../install/service/stub-service'
import { stubDiskCheck } from '../../install/disk/stub-check'
import { recordingKeyStore } from './test-support'
import { LAUNCHCTL } from '../../install/launch-agent'
import { LSOF } from '../../install/service/launch-agent-service'
import { diskSync } from '../../../system/fs/atomic'
import { posixOnly } from '../../../../test/platform-guards'

const worlds: FakeWorld[] = []
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.cleanup()
})

const CODE = /([0-9A-HJKMNP-TV-Z]{5}-){10}[0-9A-HJKMNP-TV-Z]{5}/

/** A world holding a seeded store, plaintext or encrypted with `key`, whose prompts answer from what was printed. */
function world(key: string | null, answer: (out: string[]) => string = (out) => printedCode(out).split('-').slice(-2).join('-')): { w: FakeWorld; env: InstallEnv; path: string } {
  const w = createWorld({ keychainRefs: key === null ? [] : [DB_KEY_REF] })
  worlds.push(w)
  if (key !== null) w.keychainValues.set(DB_KEY_REF, key)
  const keys: DbKeyStore = key === null ? NO_DB_KEYS : { name: 'test', read: () => key, exists: () => true }
  templateStore(key === null ? 'plain' : 'encrypted', w.dataDir, key ?? undefined)
  const store = openStore(w.dataDir, { keys })
  upsertProject(store.db, { key: 'p', kind: 'path', displayName: 'p' }, T0)
  const session = seedSession(store, 'claude-code', 's')
  for (let i = 0; i < 10; i++) seedObservation(store, { sessionId: session, projectKey: 'p', host: 'claude-code', title: `note ${i}`, at: T0 + i })
  store.db.close()
  const env: InstallEnv = { ...w.env, io: { ...w.env.io, interactive: true, ask: async () => answer(w.out), askSecret: async () => answer(w.out) } }
  return { w, env, path: join(w.dataDir, DB_FILE) }
}

function printedCode(out: readonly string[]): string {
  const line = [...out].reverse().find((entry) => CODE.test(entry))
  if (line === undefined) throw new Error('no recovery code printed')
  return CODE.exec(line)![0]
}

const rows = (db: ReturnType<typeof openPlain>): number => {
  try {
    return db.query<{ n: number }, []>('SELECT count(*) AS n FROM observations').get()!.n
  } finally {
    db.close()
  }
}

test('kinfold encrypt shows a code, waits for its last group, then encrypts with the key it put in the Keychain', async () => {
  const { w, env, path } = world(null)
  expect(await runKeyCommand(env, 'encrypt')).toBe(EXIT_OK)
  const key = w.keychainValues.get(DB_KEY_REF)!
  expect(key).toMatch(/^[0-9a-f]{64}$/)
  expect(decodeRecoveryCode(printedCode(w.out))).toBe(key)
  expect(fileState(path)).toBe('encrypted')
  expect(rows(openEncrypted(path, key))).toBe(10)
  expect(existsSync(maintenancePath(path))).toBe(false)
  expect(existsSync(backupPath(path))).toBe(false)
  expect(w.out.join('\n')).not.toContain(key)
  expect(w.securityCalls.some((call) => call.args.join(' ').includes(key))).toBe(false)
  expect(w.out).toContain('memory.db is encrypted.')
})

test('the wrong last group, or no terminal, changes nothing', async () => {
  const typo = world(null, () => 'ZZZZZ')
  expect(await runKeyCommand(typo.env, 'encrypt')).toBe(EXIT_FAILED)
  expect(fileState(typo.path)).toBe('plain')
  expect(typo.w.keychain.has(DB_KEY_REF)).toBe(false)
  expect(typo.w.out.at(-1)).toBe('kinfold encrypt: those were not the last two groups; nothing changed')
  const pipe = world(null)
  expect(await runKeyCommand({ ...pipe.env, io: { ...pipe.env.io, interactive: false } }, 'encrypt')).toBe(EXIT_FAILED)
  expect(pipe.w.out.at(-1)).toContain('needs a terminal')
  expect(fileState(pipe.path)).toBe('plain')
})

test('another process holding the store makes encrypt refuse, the store stays plaintext, and the key it wrote goes', async () => {
  const { w, env, path } = world(null)
  const other = openPlain(path, { readonly: true })
  other.query('SELECT 1').get()
  try {
    expect(await runKeyCommand(env, 'encrypt')).toBe(EXIT_FAILED)
  } finally {
    other.close()
  }
  expect(w.out.at(-1)).toContain('another process is using memory.db')
  expect(fileState(path)).toBe('plain')
  expect(w.keychain.has(DB_KEY_REF)).toBe(false)
  expect(existsSync(maintenancePath(path))).toBe(false)
})

test('kinfold rekey moves the store to a new key and a new code; the old key stops working and db-key-next goes', async () => {
  const old = newDbKey()
  const { w, env, path } = world(old)
  expect(await runKeyCommand(env, 'rekey')).toBe(EXIT_OK)
  const key = w.keychainValues.get(DB_KEY_REF)!
  expect(key).not.toBe(old)
  expect(decodeRecoveryCode(printedCode(w.out))).toBe(key)
  expect(w.keychain.has(DB_KEY_NEXT_REF)).toBe(false)
  expect(() => openEncrypted(path, old)).toThrow(expect.objectContaining({ kind: 'bad_key' }))
  expect(rows(openEncrypted(path, key))).toBe(10)
})

test('if moving the new key into db-key fails after a good rekey, nothing is deleted and the way back is named', async () => {
  const old = newDbKey()
  const { w, env, path } = world(old)
  let writes = 0
  // The first write (db-key-next) works; the second (db-key, after the conversion) fails.
  const security: InstallEnv['security'] = (invocation) => (invocation.args[0] === '-i' && ++writes === 2 ? { exitCode: 1, stdout: '' } : env.security(invocation))
  const failing: InstallEnv = { ...env, security, keychain: securityCliApi(security) }
  expect(await runKeyCommand(failing, 'rekey')).toBe(EXIT_FAILED)
  expect(w.out.at(-1)).toContain(`memory.db was converted, but the new key is still under ${DB_KEY_NEXT_REF}`)
  const next = w.keychainValues.get(DB_KEY_NEXT_REF)!
  expect(w.keychain.has(DB_KEY_NEXT_REF)).toBe(true)
  expect(rows(openEncrypted(path, next))).toBe(10)
  // The Keychain replaces an item by deleting it first, so db-key is gone too: resume must not need it.
  expect(w.keychain.has(DB_KEY_REF)).toBe(false)
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_OK)
  expect(w.out).toContain('the rekey had finished; its last step is done now')
  expect(w.keychainValues.get(DB_KEY_REF)).toBe(next)
  expect(w.keychain.has(DB_KEY_NEXT_REF)).toBe(false)
  expect(existsSync(maintenancePath(path))).toBe(false)
  expect(rows(openEncrypted(path, next))).toBe(10)
})

test('kinfold decrypt asks for the word, stores plaintext again and deletes the key', async () => {
  const key = newDbKey()
  const { w, env, path } = world(key, () => 'decrypt')
  expect(await runKeyCommand(env, 'decrypt')).toBe(EXIT_OK)
  expect(fileState(path)).toBe('plain')
  expect(rows(openPlain(path))).toBe(10)
  expect(w.keychain.has(DB_KEY_REF)).toBe(false)
  const refused = world(newDbKey(), () => 'yes')
  expect(await runKeyCommand(refused.env, 'decrypt')).toBe(EXIT_FAILED)
  expect(fileState(refused.path)).toBe('encrypted')
})

test('show-recovery prints the code for the stored key, only to a terminal', async () => {
  const key = newDbKey()
  const { w, env } = world(key)
  expect(await runKeyCommand(env, 'show-recovery')).toBe(EXIT_OK)
  expect(w.out.at(-1)).toBe(`recovery code: ${encodeRecoveryCode(key)}`)
  expect(await runKeyCommand({ ...env, io: { ...env.io, interactive: false } }, 'show-recovery')).toBe(EXIT_FAILED)
})

test('key recover puts the key back from a code on stdin, only when the code opens the store', async () => {
  const key = newDbKey()
  const { w, env } = world(key)
  w.keychain.delete(DB_KEY_REF)
  w.keychainValues.delete(DB_KEY_REF)
  const piped = (code: string): InstallEnv => ({ ...env, io: { ...env.io, interactive: false, readStdin: async () => `${code}\n` } })
  expect(await runKeyCommand(piped(encodeRecoveryCode(newDbKey())), 'recover')).toBe(EXIT_FAILED)
  expect(w.out.at(-1)).toBe('kinfold recover: that recovery code does not open memory.db; nothing changed')
  expect(await runKeyCommand(piped('not a code'), 'recover')).toBe(EXIT_FAILED)
  expect(w.keychain.has(DB_KEY_REF)).toBe(false)
  expect(await runKeyCommand(piped(encodeRecoveryCode(key).toLowerCase()), 'recover')).toBe(EXIT_OK)
  expect(w.keychainValues.get(DB_KEY_REF)).toBe(key)
})

test('each command refuses the wrong state', async () => {
  const plain = world(null)
  expect(await runKeyCommand(plain.env, 'rekey')).toBe(EXIT_FAILED)
  expect(plain.w.out.at(-1)).toBe('kinfold rekey: memory.db is not encrypted; kinfold encrypt converts it')
  const encrypted = world(newDbKey())
  expect(await runKeyCommand(encrypted.env, 'encrypt')).toBe(EXIT_FAILED)
  expect(encrypted.w.out.at(-1)).toBe('kinfold encrypt: memory.db is already encrypted')
  expect(await runKeyCommand({ ...encrypted.env, platform: 'linux' }, 'encrypt')).toBe(EXIT_FAILED)
})

test('encrypt waits for an agent session to let go of the store, then converts', async () => {
  const { w, env, path } = world(null)
  const other = openPlain(path, { readonly: true })
  other.query('SELECT 1').get()
  let sleeps = 0
  const waiting: InstallEnv = { ...env, sleep: async () => { if (++sleeps === 3) other.close() } }
  expect(await runKeyCommand(waiting, 'encrypt')).toBe(EXIT_OK)
  expect(sleeps).toBe(3)
  expect(w.out.some((line) => line.startsWith('waiting up to 36 s for agent sessions to let go of memory.db'))).toBe(true)
  expect(fileState(path)).toBe('encrypted')
})

// ---- Another run that finishes while this one waits at a prompt ------------------

/** Puts `key` in the fake Keychain, as another run would. */
function storeInKeychain(w: FakeWorld, ref: string, key: string): void {
  w.keychain.add(ref)
  w.keychainValues.set(ref, key)
}

test('encrypt left at its prompt while another run encrypts the store refuses, and the other key stays', async () => {
  const other = newDbKey()
  const setup = world(null)
  const { w, path } = setup
  const env: InstallEnv = { ...setup.env, io: { ...setup.env.io, ask: async (...args) => {
    storeInKeychain(w, DB_KEY_REF, other)
    rekeyByHand(path, null, other)
    return setup.env.io.ask(...args)
  } } }
  expect(await runKeyCommand(env, 'encrypt')).toBe(EXIT_FAILED)
  expect(w.out.at(-1)).toBe('kinfold encrypt: memory.db is already encrypted')
  expect(w.keychainValues.get(DB_KEY_REF)).toBe(other)
  expect(rows(openEncrypted(path, other))).toBe(10)
  expect(existsSync(maintenancePath(path))).toBe(false)
})

test('encrypt left at its prompt does not write over a db-key that appeared meanwhile', async () => {
  const other = newDbKey()
  const setup = world(null)
  const { w, path } = setup
  const env: InstallEnv = { ...setup.env, io: { ...setup.env.io, ask: async (...args) => {
    storeInKeychain(w, DB_KEY_REF, other)
    return setup.env.io.ask(...args)
  } } }
  expect(await runKeyCommand(env, 'encrypt')).toBe(EXIT_FAILED)
  expect(w.out.at(-1)).toContain(`already holds ${DB_KEY_REF}`)
  expect(w.keychainValues.get(DB_KEY_REF)).toBe(other)
  expect(fileState(path)).toBe('plain')
  expect(existsSync(maintenancePath(path))).toBe(false)
})

test('a run whose marker appeared during the prompt keeps it, and the keys it wrote', async () => {
  const old = newDbKey()
  const next = newDbKey()
  const setup = world(old)
  const { w, path } = setup
  const marker = JSON.stringify({ op: 'restore', pid: process.ppid, startedAt: 0, previous: 'encrypted', encrypted: true, keepPrevious: false, settings: {} })
  const env: InstallEnv = { ...setup.env, io: { ...setup.env.io, ask: async (...args) => {
    writeFileSync(maintenancePath(path), marker)
    storeInKeychain(w, DB_KEY_NEXT_REF, next)
    return setup.env.io.ask(...args)
  } } }
  expect(await runKeyCommand(env, 'rekey')).toBe(EXIT_FAILED)
  expect(w.out.at(-1)).toBe(`kinfold rekey: a kinfold restore is running (pid ${process.ppid}); wait for it`)
  expect(readFileSync(maintenancePath(path), 'utf8')).toBe(marker)
  expect(w.keychainValues.get(DB_KEY_NEXT_REF)).toBe(next)
  expect(w.keychainValues.get(DB_KEY_REF)).toBe(old)
})

test('rekey does not write over db-key-next when that is the key that opens the store', async () => {
  const stale = newDbKey()
  const { w, env, path } = world(stale)
  const live = newDbKey()
  // A rekey that converted the store, whose marker someone removed by hand.
  rekeyByHand(path, stale, live)
  storeInKeychain(w, DB_KEY_NEXT_REF, live)
  expect(await runKeyCommand(env, 'rekey')).toBe(EXIT_FAILED)
  expect(w.out.at(-1)).toContain('does not open memory.db; nothing changed')
  expect(w.keychainValues.get(DB_KEY_NEXT_REF)).toBe(live)
  expect(rows(openEncrypted(path, live))).toBe(10)
})

posixOnly('folder fsync')('the marker is on disk, whole, before a key is written or the store changes', async () => {
  const { w, env, path } = world(null)
  const real = diskSync.fsync
  const seen: string[] = []
  diskSync.fsync = (fd) => {
    if (seen.length < 2) {
      const marker = JSON.parse(readFileSync(maintenancePath(path), 'utf8')) as Journal
      seen.push(`${fstatSync(fd).isDirectory() ? 'folder' : 'marker'}: ${marker.op}, key ${w.keychain.has(DB_KEY_REF)}, store ${fileState(path)}`)
    }
    real(fd)
  }
  try {
    expect(await runKeyCommand(env, 'encrypt')).toBe(EXIT_OK)
  } finally {
    diskSync.fsync = real
  }
  expect(seen).toEqual(['marker: encrypt, key false, store plain', 'folder: encrypt, key false, store plain'])
})

// ---- Runs that were cut short, and kinfold key resume --------------------------

/** A pid no process has, so the journal reads as a run that died. */
const DEAD_PID = 2 ** 22 - 7

function journal(path: string, entry: Omit<Journal, 'pid' | 'startedAt'>): void {
  writeFileSync(maintenancePath(path), JSON.stringify({ ...entry, pid: DEAD_PID, startedAt: 0 }))
}

/** The rekey a killed run would have done, by hand: out of WAL, rekey, back to WAL. */
function rekeyByHand(path: string, from: string | null, to: string | null): void {
  const db = from === null ? openPlain(path) : openEncrypted(path, from)
  db.exec('PRAGMA journal_mode = DELETE')
  db.exec(to === null ? "PRAGMA rekey = ''" : `PRAGMA rekey = 'raw:${to}'`)
  db.exec('PRAGMA journal_mode = WAL')
  db.close()
}

test('encrypt killed after the rekey, before its backup went: resume sees the store open with the key and every count match, and finishes', async () => {
  const { w, env, path } = world(null)
  const key = newDbKey()
  w.keychain.add(DB_KEY_REF)
  w.keychainValues.set(DB_KEY_REF, key)
  journal(path, { op: 'encrypt', source: null, target: DB_KEY_REF })
  copyFileSync(path, backupPath(path))
  rekeyByHand(path, null, key)
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_OK)
  expect(w.out).toContain('the encrypt had finished; its backup is removed')
  expect(existsSync(backupPath(path))).toBe(false)
  expect(existsSync(maintenancePath(path))).toBe(false)
  expect(rows(openEncrypted(path, key))).toBe(10)
})

test('encrypt killed mid-rekey, the file torn: resume puts the backup back and takes the key away', async () => {
  const { w, env, path } = world(null)
  w.keychain.add(DB_KEY_REF)
  w.keychainValues.set(DB_KEY_REF, newDbKey())
  journal(path, { op: 'encrypt', source: null, target: DB_KEY_REF })
  copyFileSync(path, backupPath(path))
  writeFileSync(path, Buffer.alloc(8192, 0x5a))
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_OK)
  expect(w.out).toContain('the encrypt had not finished; memory.db is back as it was')
  expect(fileState(path)).toBe('plain')
  expect(rows(openPlain(path))).toBe(10)
  expect(w.keychain.has(DB_KEY_REF)).toBe(false)
  expect(existsSync(maintenancePath(path))).toBe(false)
})

test('encrypt killed before it touched the file: resume undoes the key and clears the marker', async () => {
  const { w, env, path } = world(null)
  w.keychain.add(DB_KEY_REF)
  w.keychainValues.set(DB_KEY_REF, newDbKey())
  journal(path, { op: 'encrypt', source: null, target: DB_KEY_REF })
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_OK)
  expect(w.out).toContain('the encrypt had not changed memory.db; it is as it was')
  expect(w.keychain.has(DB_KEY_REF)).toBe(false)
  expect(rows(openPlain(path))).toBe(10)
})

/** The first part of memory.db under the backup's name, as a kill during the copy leaves it. */
function cutShortBackup(path: string): void {
  const whole = readFileSync(path)
  writeFileSync(backupPath(path), whole.subarray(0, Math.floor(whole.length / 2)))
}

test('encrypt killed while its backup was being copied: resume proves the store is untouched, removes the part copy and clears the marker', async () => {
  const { w, env, path } = world(null)
  storeInKeychain(w, DB_KEY_REF, newDbKey())
  journal(path, { op: 'encrypt', source: null, target: DB_KEY_REF })
  cutShortBackup(path)
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_OK)
  expect(w.out).toContain('the encrypt had not changed memory.db; it is as it was, and the unfinished backup is removed')
  expect(existsSync(backupPath(path))).toBe(false)
  expect(existsSync(maintenancePath(path))).toBe(false)
  expect(w.keychain.has(DB_KEY_REF)).toBe(false)
  expect(fileState(path)).toBe('plain')
  expect(rows(openPlain(path))).toBe(10)
})

test('rekey killed while its backup was being copied: the store keeps its key and the new one goes', async () => {
  const old = newDbKey()
  const { w, env, path } = world(old)
  storeInKeychain(w, DB_KEY_NEXT_REF, newDbKey())
  journal(path, { op: 'rekey', source: DB_KEY_REF, target: DB_KEY_NEXT_REF })
  cutShortBackup(path)
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_OK)
  expect(existsSync(backupPath(path))).toBe(false)
  expect(w.keychainValues.get(DB_KEY_REF)).toBe(old)
  expect(w.keychain.has(DB_KEY_NEXT_REF)).toBe(false)
  expect(rows(openEncrypted(path, old))).toBe(10)
})

test('a part backup beside a store that no longer opens with the old key is kept', async () => {
  const { w, env, path } = world(null)
  const key = newDbKey()
  storeInKeychain(w, DB_KEY_REF, key)
  journal(path, { op: 'encrypt', source: null, target: DB_KEY_REF })
  cutShortBackup(path)
  rekeyByHand(path, null, key)
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_FAILED)
  expect(existsSync(backupPath(path))).toBe(true)
  expect(w.keychainValues.get(DB_KEY_REF)).toBe(key)
  expect(existsSync(maintenancePath(path))).toBe(true)
})

test('rekey killed after the conversion, before the key moved: resume moves db-key-next into db-key', async () => {
  const old = newDbKey()
  const { w, env, path } = world(old)
  const key = newDbKey()
  w.keychain.add(DB_KEY_NEXT_REF)
  w.keychainValues.set(DB_KEY_NEXT_REF, key)
  journal(path, { op: 'rekey', source: DB_KEY_REF, target: DB_KEY_NEXT_REF })
  rekeyByHand(path, old, key)
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_OK)
  expect(w.keychainValues.get(DB_KEY_REF)).toBe(key)
  expect(w.keychain.has(DB_KEY_NEXT_REF)).toBe(false)
  expect(rows(openEncrypted(path, key))).toBe(10)
})

test('decrypt killed after its key went, before the marker did: resume clears the marker', async () => {
  const { w, env, path } = world(null)
  journal(path, { op: 'decrypt', source: DB_KEY_REF, target: null })
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_OK)
  expect(w.out).toContain('the decrypt had finished; its last step is done now')
  expect(existsSync(maintenancePath(path))).toBe(false)
  expect(rows(openPlain(path))).toBe(10)
})

test('a backup whose key is gone is kept: resume refuses rather than read it as plaintext', async () => {
  const key = newDbKey()
  const { w, env, path } = world(key)
  w.keychain.delete(DB_KEY_REF)
  w.keychainValues.delete(DB_KEY_REF)
  journal(path, { op: 'decrypt', source: DB_KEY_REF, target: null })
  copyFileSync(path, backupPath(path))
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_FAILED)
  expect(w.out.at(-1)).toContain('does not open with the old key; nothing was changed')
  expect(w.out.at(-1)).toContain('run kinfold key recover')
  expect(rows(openEncrypted(backupPath(path), key))).toBe(10)
  expect(existsSync(maintenancePath(path))).toBe(true)
})

test('with no run to resume, resume removes the snapshot a killed restore had staged, unless a restore is running', async () => {
  const { w, env, path } = world(null)
  const staged = join(stagingDir(w.dataDir), DB_FILE)
  mkdirSync(stagingDir(w.dataDir), { mode: 0o700 })
  writeFileSync(staged, 'a staged snapshot')
  // A live process other than this one: the parent that runs the tests.
  writeFileSync(join(w.dataDir, 'restore.lock'), `${process.ppid}\n${Date.now()}\n`)
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_OK)
  expect(existsSync(staged)).toBe(true)
  writeFileSync(join(w.dataDir, 'restore.lock'), `${DEAD_PID}\n${Date.now()}\n`)
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_OK)
  expect(w.out.at(-1)).toBe('removed the copy of a backup that a restore cut short had left; memory.db was not touched')
  expect(existsSync(stagingDir(w.dataDir))).toBe(false)
  expect(existsSync(join(w.dataDir, 'restore.lock'))).toBe(false)
  expect(rows(openPlain(path))).toBe(10)
})

test('while a run is cut short, the other commands refuse and point at resume; a backup that does not open is never deleted', async () => {
  const { w, env, path } = world(null)
  journal(path, { op: 'encrypt', source: null, target: DB_KEY_REF })
  expect(await runKeyCommand(env, 'encrypt')).toBe(EXIT_FAILED)
  expect(w.out.at(-1)).toBe('kinfold encrypt: a kinfold encrypt was cut short; run kinfold key resume first')
  // memory.db does not open either, so the backup may be all there is.
  writeFileSync(backupPath(path), Buffer.alloc(4096, 0x11))
  writeFileSync(path, Buffer.alloc(8192, 0x5a))
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_FAILED)
  expect(w.out.at(-1)).toContain('does not open with the old key; nothing was changed')
  expect(existsSync(backupPath(path))).toBe(true)
  expect(existsSync(maintenancePath(path))).toBe(true)
})

/** `key recover` with this code on stdin. */
const recoverWith = (env: InstallEnv, key: string): Promise<number> =>
  runKeyCommand({ ...env, io: { ...env.io, interactive: false, readStdin: async () => `${encodeRecoveryCode(key)}\n` } }, 'recover')

test('a cut-short run whose keys are gone: resume names key recover, and key recover with the right code ends it', async () => {
  const old = newDbKey()
  const { w, env, path } = world(old)
  const key = newDbKey()
  journal(path, { op: 'rekey', source: DB_KEY_REF, target: DB_KEY_NEXT_REF })
  rekeyByHand(path, old, key)
  w.keychain.delete(DB_KEY_REF)
  w.keychainValues.delete(DB_KEY_REF)
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_FAILED)
  expect(w.out.at(-1)).toContain('Run kinfold key recover with your recovery code')

  // The old code opens nothing now, so the run stays on record.
  expect(await recoverWith(env, old)).toBe(EXIT_FAILED)
  expect(w.out.at(-1)).toBe('kinfold recover: that recovery code does not open memory.db; nothing changed')
  expect(existsSync(maintenancePath(path))).toBe(true)
  expect(w.keychain.has(DB_KEY_REF)).toBe(false)

  expect(await recoverWith(env, key)).toBe(EXIT_OK)
  expect(w.keychainValues.get(DB_KEY_REF)).toBe(key)
  expect(existsSync(maintenancePath(path))).toBe(false)
  expect(rows(openEncrypted(path, key))).toBe(10)
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_OK)
  expect(w.out.at(-1)).toContain('nothing to resume')
})

for (const torn of [false, true]) {
  test(`key recover with a cut-short run's backup beside a ${torn ? 'torn' : 'whole'} store: the wrong code keeps everything, the right one ends the run`, async () => {
    const key = newDbKey()
    const { w, env, path } = world(key)
    w.keychain.delete(DB_KEY_REF)
    w.keychainValues.delete(DB_KEY_REF)
    journal(path, { op: 'decrypt', source: DB_KEY_REF, target: null })
    copyFileSync(path, backupPath(path))
    const whole = readFileSync(path)
    // The first page is right, so the code opens it; what follows is not.
    if (torn) writeFileSync(path, Buffer.concat([whole.subarray(0, 4096), Buffer.alloc(whole.length - 4096, 0x5a)]))

    expect(await recoverWith(env, newDbKey())).toBe(EXIT_FAILED)
    expect(w.out.at(-1)).toBe('kinfold recover: that recovery code does not open memory.db; nothing changed')
    expect(readFileSync(backupPath(path))).toEqual(whole)
    expect(existsSync(maintenancePath(path))).toBe(true)
    expect(w.keychain.has(DB_KEY_REF)).toBe(false)

    expect(await recoverWith(env, key)).toBe(EXIT_OK)
    expect(w.keychainValues.get(DB_KEY_REF)).toBe(key)
    expect(existsSync(backupPath(path))).toBe(false)
    expect(existsSync(maintenancePath(path))).toBe(false)
    expect(rows(openEncrypted(path, key))).toBe(10)
  })
}

test('key recover starts the service a cut-short run had stopped', async () => {
  const key = newDbKey()
  const { env, path } = world(key)
  journal(path, { op: 'decrypt', source: DB_KEY_REF, target: null })
  const service = fakeService({ running: false })
  expect(await recoverWith({ ...env, service }, key)).toBe(EXIT_OK)
  expect(service.calls).toContain('start')
})

test('a run that began while key recover waited for the code keeps its marker, its backup and its new key', async () => {
  for (const cutShortBefore of [true, false]) {
    const key = newDbKey()
    const { w, env, path } = world(key)
    if (cutShortBefore) journal(path, { op: 'decrypt', source: DB_KEY_REF, target: null })
    const live = JSON.stringify({ op: 'rekey', source: DB_KEY_REF, target: DB_KEY_NEXT_REF, pid: process.ppid, startedAt: 5 })
    const readStdin = async (): Promise<string> => {
      writeFileSync(maintenancePath(path), live)
      copyFileSync(path, backupPath(path))
      w.keychain.add(DB_KEY_NEXT_REF)
      w.keychainValues.set(DB_KEY_NEXT_REF, newDbKey())
      return `${encodeRecoveryCode(key)}\n`
    }
    expect(await runKeyCommand({ ...env, io: { ...env.io, interactive: false, readStdin } }, 'recover')).toBe(EXIT_FAILED)
    expect(w.out.at(-1)).toContain('a kinfold rekey is running')
    expect(readFileSync(maintenancePath(path), 'utf8')).toBe(live)
    expect(existsSync(backupPath(path))).toBe(true)
    expect(w.keychainValues.has(DB_KEY_NEXT_REF)).toBe(true)
  }
})

test('key recover changes nothing when the store is torn and the backup is too', async () => {
  const key = newDbKey()
  const { w, env, path } = world(key)
  w.keychain.delete(DB_KEY_REF)
  w.keychainValues.delete(DB_KEY_REF)
  journal(path, { op: 'decrypt', source: DB_KEY_REF, target: null })
  const whole = readFileSync(path)
  const half = Buffer.concat([whole.subarray(0, 4096), Buffer.alloc(whole.length - 4096, 0x5a)])
  for (const file of [path, backupPath(path)]) writeFileSync(file, half)
  expect(await recoverWith(env, key)).toBe(EXIT_FAILED)
  for (const file of [path, backupPath(path)]) expect(readFileSync(file)).toEqual(half)
  expect(existsSync(maintenancePath(path))).toBe(true)
})

test('key recover leaves the marker of a run that is alive, of a restore and of an unknown run', async () => {
  const key = newDbKey()
  const { w, env, path } = world(key)
  const restore = { op: 'restore', pid: DEAD_PID, startedAt: 0, previous: 'none', encrypted: true, keepPrevious: false, settings: {} }
  for (const [entry, reason] of [
    [{ op: 'rekey', source: DB_KEY_REF, target: DB_KEY_NEXT_REF, pid: process.ppid, startedAt: 0 }, 'a kinfold rekey is running'],
    [restore, 'a kinfold restore was cut short; run kinfold key resume first'],
    [{}, 'was cut short; run kinfold key resume first'],
  ] as const) {
    writeFileSync(maintenancePath(path), JSON.stringify(entry))
    expect(await recoverWith(env, key)).toBe(EXIT_FAILED)
    expect(w.out.at(-1)).toContain(reason)
    expect(JSON.parse(readFileSync(maintenancePath(path), 'utf8'))).toEqual(entry)
  }
})

test('a run that is still alive is left alone', async () => {
  const { w, env, path } = world(null)
  writeFileSync(maintenancePath(path), JSON.stringify({ op: 'encrypt', source: null, target: DB_KEY_REF, pid: process.ppid, startedAt: 0 }))
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_FAILED)
  expect(w.out.at(-1)).toBe(`kinfold resume: a kinfold encrypt is still running (pid ${process.ppid}); wait for it`)
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_FAILED)
})

test('encrypt asks before replacing an existing db-key, and keeps it unless told replace', async () => {
  const { w, env, path } = world(null, () => 'no')
  w.keychain.add(DB_KEY_REF)
  w.keychainValues.set(DB_KEY_REF, 'a'.repeat(64))
  expect(await runKeyCommand(env, 'encrypt')).toBe(EXIT_FAILED)
  expect(w.out.at(-1)).toBe(`kinfold encrypt: nothing changed; ${DB_KEY_REF} is kept`)
  expect(w.keychainValues.get(DB_KEY_REF)).toBe('a'.repeat(64))
  expect(fileState(path)).toBe('plain')
})

test('show-recovery refuses when stdout is a pipe', async () => {
  const { env } = world(newDbKey())
  expect(await runKeyCommand({ ...env, io: { ...env.io, printsToTerminal: false } }, 'show-recovery')).toBe(EXIT_FAILED)
})

test('encrypt and rekey refuse when stdout is a pipe, before any code is shown or anything changes', async () => {
  const plain = world(null)
  const piped = { ...plain.env, io: { ...plain.env.io, printsToTerminal: false } }
  expect(await runKeyCommand(piped, 'encrypt')).toBe(EXIT_FAILED)
  expect(plain.w.out.at(-1)).toContain('needs a terminal on stdout, not a pipe or a file')
  expect(plain.w.out).toHaveLength(1)
  expect(fileState(plain.path)).toBe('plain')
  expect(plain.w.keychain.has(DB_KEY_REF)).toBe(false)

  const encrypted = world(newDbKey())
  const pipedKey = { ...encrypted.env, io: { ...encrypted.env.io, printsToTerminal: false } }
  expect(await runKeyCommand(pipedKey, 'rekey')).toBe(EXIT_FAILED)
  expect(encrypted.w.out.at(-1)).toContain('needs a terminal on stdout, not a pipe or a file')
  expect(fileState(encrypted.path)).toBe('encrypted')
})

test('encrypt stops and starts through the service', async () => {
  const { w, env } = world(null)
  const service = fakeService()
  expect(await runKeyCommand({ ...env, service }, 'encrypt')).toBe(EXIT_OK)
  // After the start, the wait polls isRunning while nothing answers /health.
  expect(service.calls.slice(0, 3)).toEqual(['isRunning', 'stop', 'start'])
  expect(w.commands.filter((c) => c.argv[0] === LAUNCHCTL || c.argv[0] === LSOF)).toEqual([])
})

test('encrypt with no service refuses only when a daemon still answers', async () => {
  const quiet = world(null)
  expect(await runKeyCommand({ ...quiet.env, service: null }, 'encrypt')).toBe(EXIT_OK)
  expect(quiet.w.commands.filter((c) => c.argv[0] === LAUNCHCTL || c.argv[0] === LSOF)).toEqual([])

  const answering = world(null)
  const daemon = startWorldDaemon(answering.w, answering.w.dataDir)
  try {
    expect(await runKeyCommand({ ...answering.env, service: null }, 'encrypt')).toBe(EXIT_FAILED)
    expect(answering.w.out.join('\n')).toContain('a daemon still answers /health')
    expect(fileState(answering.path)).toBe('plain')
  } finally {
    await daemon.stop()
  }
})

test('a service that was not running is not started after encrypt', async () => {
  const { env } = world(null)
  const service = fakeService({ running: false })
  expect(await runKeyCommand({ ...env, service }, 'encrypt')).toBe(EXIT_OK)
  expect(service.calls).toEqual(['isRunning'])
})

test('a service that fails to stop is started again and the store and marker are untouched', async () => {
  const { w, env, path } = world(null)
  const service = fakeService({ stopError: new Error('still loaded') })
  expect(await runKeyCommand({ ...env, service }, 'encrypt')).toBe(EXIT_FAILED)
  expect(service.calls.filter((call) => call !== 'isRunning').at(-1)).toBe('start')
  expect(w.out.join('\n')).toContain('did not stop (still loaded); it was started again; nothing was changed')
  expect(fileState(path)).toBe('plain')
  expect(existsSync(maintenancePath(path))).toBe(false)
  expect(w.keychainValues.has(DB_KEY_REF)).toBe(false)
})

test('encrypt with an unavailable service refuses while a daemon answers', async () => {
  const answering = world(null)
  const service = countingService(new StubService(answering.env, 'test service'))
  const daemon = startWorldDaemon(answering.w, answering.w.dataDir)
  try {
    expect(await runKeyCommand({ ...answering.env, service }, 'encrypt')).toBe(EXIT_FAILED)
    expect(answering.w.out.at(-1)).toContain('a daemon still answers /health')
    expect(service.steps).toEqual([])
    expect(answering.w.commands).toEqual([])
    expect(fileState(answering.path)).toBe('plain')
  } finally {
    await daemon.stop()
  }

  const quiet = world(null)
  const quietService = countingService(new StubService(quiet.env, 'test service'))
  expect(await runKeyCommand({ ...quiet.env, service: quietService }, 'encrypt')).toBe(EXIT_OK)
  expect(quietService.steps).toEqual([])
  expect(rows(openEncrypted(quiet.path, quiet.w.keychainValues.get(DB_KEY_REF)!))).toBe(10)
})

const OLD_BLOCKS = /^The plaintext backup it takes is deleted afterwards, but /

test("encrypt's old-blocks note names the macOS places on macOS", async () => {
  const { w, env } = world(null)
  expect(await runKeyCommand(env, 'encrypt')).toBe(EXIT_OK)
  expect(w.out.filter((line) => OLD_BLOCKS.test(line))).toEqual([
    'The plaintext backup it takes is deleted afterwards, but an SSD, APFS snapshots or Time Machine may keep old blocks; full-disk encryption (FileVault) covers those.',
  ])
})

test("encrypt's old-blocks note names each other OS's own places", async () => {
  for (const [platform, places] of [['linux', 'filesystem snapshots or backups'], ['win32', 'Volume Shadow Copies or File History']] as const) {
    const { w, env } = world(null)
    const other: InstallEnv = { ...env, platform, keyStore: recordingKeyStore(), diskCheck: stubDiskCheck('Test') }
    await runKeyCommand(other, 'encrypt')
    const line = w.out.find((entry) => OLD_BLOCKS.test(entry))
    expect(line).toContain(`an SSD, ${places} may keep old blocks`)
    expect(line).toContain('(Test)')
    expect(line).not.toContain('APFS')
  }
})

// ---- on a terminal -------------------------------------------------------------

const drawnLines = (term: ReturnType<typeof fakeTerminal>): string[] =>
  term.output().split('\n').map((line) => line.slice(line.lastIndexOf('\r') + 1).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').trimEnd()).filter((line) => line !== '')

test('on a terminal decrypt asks through the layer, shows a spinner for the conversion and ends on its result', async () => {
  const { w, env, path } = world(newDbKey())
  const term = fakeTerminal([...'decrypt', '\r'])
  expect(await runFramed({ ...env, terminal: term }, 'decrypt', (framed) => runKeyCommand(framed, 'decrypt'))).toBe(EXIT_OK)
  expect(fileState(path)).toBe('plain')
  expect(w.out).toEqual([])
  const lines = drawnLines(term)
  expect(lines[0]).toMatch(/^Kinfold \S+ decrypt$/)
  expect(term.output()).toContain('Type decrypt to go on:')
  expect(term.output()).toContain('decrypting memory.db')
  expect(lines.slice(-2)).toEqual(['o  memory.db is plaintext.', 'Done.'])
})

test('on a terminal a refusal is drawn as an error and the run does not end with Done', async () => {
  const { env, path } = world(newDbKey())
  const term = fakeTerminal([...'yes', '\r'])
  expect(await runFramed({ ...env, terminal: term }, 'decrypt', (framed) => runKeyCommand(framed, 'decrypt'))).toBe(EXIT_FAILED)
  expect(fileState(path)).toBe('encrypted')
  expect(drawnLines(term).slice(-2)).toEqual(['x kinfold decrypt: nothing changed', 'kinfold decrypt did not finish.'])
})

test('Ctrl-C at the question exits 130 and leaves the store as it was', async () => {
  const { env, path } = world(newDbKey())
  const term = fakeTerminal(['\u0003'])
  expect(await runFramed({ ...env, terminal: term }, 'decrypt', (framed) => runKeyCommand(framed, 'decrypt'))).toBe(130)
  expect(fileState(path)).toBe('encrypted')
  expect(drawnLines(term).at(-1)).toBe('decrypt cancelled; nothing was changed')
})

test('on a terminal encrypt shows the code on the screen only, takes its last groups through the layer, then converts', async () => {
  const { w, env, path } = world(null)
  // Types the last two groups of whatever code is on the screen when the question comes.
  const base = fakeTerminal([])
  let typed = false
  const term = {
    ...base,
    async *keys() {
      if (typed) return
      typed = true
      const code = /(?:[0-9A-Z]{5}-){10}[0-9A-Z]{5}/.exec(base.output())?.[0] ?? ''
      for (const key of decodeKeys(`${code.split('-').slice(-2).join('-')}\r`)) yield key
    },
  }
  expect(await runFramed({ ...env, terminal: term }, 'encrypt', (framed) => runKeyCommand(framed, 'encrypt'))).toBe(EXIT_OK)
  expect(fileState(path)).toBe('encrypted')
  expect(w.out).toEqual([])
  expect(drawnLines(base).slice(-2)).toEqual(['o  memory.db is encrypted.', 'Done.'])
})

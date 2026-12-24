// `kinfold encrypt | decrypt | rekey | key show-recovery | key recover | key resume`
// (`key resume` also finishes or undoes a `kinfold restore`: src/resources/backup/restore.ts).
// The database part is src/resources/sqlite/convert.ts; this file
// orders the rest so no step can strand the store without its key:
//   - a new key goes into the key store, and is read back, before the store
//     changes (rekey writes db-key-next, and moves it to db-key only once the
//     converted store checks out);
//   - encrypt and rekey show the recovery code first, and go on only once the
//     person types its last two groups back;
//   - the background service's daemon is stopped and started again around the change,
//     a hand-started one makes the command refuse (so does any daemon where the
//     service cannot be set up: kinfold never stops a process it did not start), and the maintenance marker
//     keeps hooks and MCP servers off the file meanwhile;
//   - the marker is also the journal: it names the operation and the key store
//     entry that opens the result, so `kinfold key resume` can finish or undo a run
//     that was killed, from what is on disk (a backup left behind is always the
//     original);
//   - SIGINT, SIGTERM and SIGHUP wait while the store is being changed.
// The key is never printed; the recovery code is printed only here, on request.

import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { BackupError } from '../../resources/backup/archive'
import { type RestoreJournal, type UndoJournal, readRestoreJournal, readUndoJournal } from '../../resources/backup/journal'
import { resumeRestore } from '../../resources/backup/restore'
import { resumeUndo } from '../../resources/backup/undo'
import { DB_KEY_NEXT_REF, DB_KEY_REF } from '../../resources/secrets/credentials'
import type { KeyStore } from '../../resources/secrets/key-store'
import { createKeychainStore, securityCliApi } from '../../resources/secrets/stores/keychain'
import { ConvertError, checkedCounts, convertStore, foundBackupPath, restoreBackup, sameCounts } from '../../resources/sqlite/convert'
import { type DbKeyStore, dbKeyStoreOf, newDbKey } from '../../resources/sqlite/keys'
import { createMaintenanceMarker } from '../../resources/sqlite/marker'
import { fileState, maintenancePath, openEncrypted } from '../../resources/sqlite/open'
import { RecoveryCodeError, decodeRecoveryCode, encodeRecoveryCode } from '../../resources/sqlite/recovery'
import { DB_FILE } from '../../resources/store/data-dir'
import { waitForHealth, waitForStart } from './daemon-client'
import { diskCheckOf } from './disk/check'
import { type InstallEnv, errorMessage, platformOf } from '../../resources/install-plan/env'
import { SqliteError } from '../../resources/sqlite/types'
import type { OsName } from '../../system/platform/platform'
import { EXIT_FAILED, EXIT_OK } from './install'
import { capitalized, keyStoreOf } from './key-store-choice'
import { HEALTH_WAIT_MS } from './plan'
import { PromptCancelled } from './prompt/prompts'
import { confirmRecoveryCode, recoverySinkFromEnv } from './recovery-confirm'
import { sweepStaged } from './restore-lock'
import { remoteSession } from '../../resources/secrets/owner-check'
import { managedServiceOf } from './service/control'

export const KEY_COMMANDS = ['encrypt', 'decrypt', 'rekey', 'show-recovery', 'recover', 'resume'] as const
export type KeyCommand = (typeof KEY_COMMANDS)[number]

/** MCP servers close an idle reader after READER_TTL_MS (30 s); the marker stops them reopening, so a few seconds past that the file is free. */
export const LOCK_ATTEMPTS = 36
export const LOCK_RETRY_MS = 1_000
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

class Refusal extends Error {}

type Op = 'encrypt' | 'decrypt' | 'rekey'

/** What the marker records: enough for `kinfold key resume` to tell how a killed run ended. */
export interface Journal {
  op: Op
  pid: number
  startedAt: number
  /** The key store entry whose key opens the store before the change; null: plaintext. */
  source: string | null
  /** The entry whose key opens it after; null: plaintext. */
  target: string | null
}

interface Context {
  env: InstallEnv
  path: string
  store: KeyStore
  keys: DbKeyStore
  log: (line: string) => void
}

/** Today's refusal on a platform with no key store. */
export function noKeyStoreRefusal(platform: string): string {
  return `encryption needs the macOS Keychain; ${platform} gets its key store in a later release`
}

function context(env: InstallEnv): Context {
  const store = keyStoreOf(env)
  if (store === null) throw new Refusal(noKeyStoreRefusal(env.platform))
  return { env, path: join(env.dataDir, DB_FILE), store, keys: dbKeyStoreOf(store), log: env.out }
}

/** Writes the key and reads it back; the read is the same one a hook makes, so a store prompt would show here first. */
function storeKey(ctx: Context, ref: string, key: string): void {
  ctx.store.set(ref, key)
  if (ctx.store.get(ref) !== key) throw new Refusal(`${ctx.store.place} entry ${ref} did not read back; nothing was converted`)
}

function keyAt(ctx: Context, ref: string | null): string | null {
  if (ref === null) return null
  const key = ctx.store.get(ref)
  if (key === null) throw new Refusal(`${ctx.store.place} has no ${ref}`)
  return key
}

/** Prints the code and waits for its last two groups; false when the person typed something else. */
const confirmCode = (ctx: Context, code: string): Promise<boolean> => confirmRecoveryCode(recoverySinkFromEnv(ctx.env), code)

interface Daemon {
  restart: boolean
}

async function startDaemon(ctx: Pick<Context, 'env' | 'log'>, daemon: Daemon): Promise<void> {
  const service = managedServiceOf(ctx.env)
  if (!daemon.restart || service === null) {
    ctx.log('daemon: it was not running as a service; start it when you are ready')
    return
  }
  try {
    await service.start()
  } catch (error: unknown) {
    ctx.log(`warning: the ${service.label} did not start (${errorMessage(error)})`)
  }
  const started = await waitForStart(ctx.env, service)
  if (started.ok) ctx.log('daemon: started again')
  else if (started.reason === 'not-running') ctx.log(`warning: the ${service.label} stopped running before the daemon answered /health; see its log`)
  else ctx.log('warning: the daemon did not answer /health after the restart; it may still be opening a large store, so check kinfold status in a minute')
}

async function stopDaemon(ctx: Context): Promise<Daemon> {
  const service = managedServiceOf(ctx.env)
  const loaded = service !== null && (await service.isRunning())
  if (loaded) {
    try {
      await service.stop()
    } catch (error: unknown) {
      // bootout was already sent: unless the service is still up, put it back before refusing.
      const stillUp = await service.isRunning()
      if (!stillUp) await startDaemon(ctx, { restart: true })
      throw new Refusal(`the ${service.label} did not stop (${errorMessage(error)}); ${stillUp ? 'it is still running' : 'it was started again'}; nothing was changed`)
    }
    ctx.log(`daemon: stopped the ${service.label}`)
  }
  if (!(await waitForHealth(ctx.env, false, HEALTH_WAIT_MS))) {
    if (loaded) await startDaemon(ctx, { restart: true })
    throw new Refusal('a daemon still answers /health (one started by hand?); stop it and run this again')
  }
  return { restart: loaded }
}

/** Who still holds memory.db, for the "another process" refusal: pids and command names only. */
async function holders(ctx: Context): Promise<string> {
  return (await managedServiceOf(ctx.env)?.fileHolders(ctx.path)) ?? ''
}

/** Retries while another process holds the file: agent sessions let go of an idle reader within 30 s and cannot reopen past the marker. */
async function convertWhenFree(ctx: Context, from: string | null, to: string | null): Promise<ReturnType<typeof convertStore>> {
  for (let attempt = 1; ; attempt++) {
    try {
      return convertStore({ path: ctx.path, from, to, log: ctx.log })
    } catch (error: unknown) {
      if (!(error instanceof ConvertError) || error.stage !== 'lock' || attempt >= LOCK_ATTEMPTS) throw error
      if (attempt === 1) ctx.log(`waiting up to ${Math.round((LOCK_ATTEMPTS * LOCK_RETRY_MS) / 1000)} s for agent sessions to let go of memory.db; their memory tools answer "unavailable" meanwhile`)
      await ctx.env.sleep(LOCK_RETRY_MS)
    }
  }
}

// ---- What each operation does around the conversion -------------------------

/** Only once the converted store checked out. A failure here leaves the store converted: it is reported, never undone. */
function finish(ctx: Context, op: Op): void {
  if (op === 'rekey') {
    storeKey(ctx, DB_KEY_REF, keyAt(ctx, DB_KEY_NEXT_REF)!)
    ctx.store.delete(DB_KEY_NEXT_REF)
  }
  if (op === 'decrypt') ctx.store.delete(DB_KEY_REF)
}

/**
 * Only when the store is as it was before: the key the run added goes again.
 * A run that knows the key it wrote passes it as `added`, and an entry holding
 * any other key stays: another run put it there.
 */
function undo(ctx: Context, op: Op, added?: string | null): void {
  const ref = op === 'encrypt' ? DB_KEY_REF : op === 'rekey' ? DB_KEY_NEXT_REF : null
  if (ref === null || (added !== undefined && ctx.store.get(ref) !== added)) return
  ctx.store.delete(ref)
}

function stranded(ctx: Context, op: Op): string {
  if (op === 'encrypt') return 'a last step failed'
  if (op === 'rekey') return `the new key is still under ${DB_KEY_NEXT_REF}, not ${DB_KEY_REF}; run kinfold key resume`
  return `${ctx.store.place} still holds ${DB_KEY_REF}; run kinfold key resume`
}

function journalFor(op: Op): Journal {
  const source = op === 'encrypt' ? null : DB_KEY_REF
  const target = op === 'decrypt' ? null : op === 'rekey' ? DB_KEY_NEXT_REF : DB_KEY_REF
  return { op, pid: process.pid, startedAt: Date.now(), source, target }
}

export function readJournal(path: string): Journal | null {
  try {
    const value = JSON.parse(readFileSync(maintenancePath(path), 'utf8')) as Partial<Journal>
    const ref = (r: unknown) => r === null || r === DB_KEY_REF || r === DB_KEY_NEXT_REF
    if ((value.op === 'encrypt' || value.op === 'decrypt' || value.op === 'rekey') && typeof value.pid === 'number' && ref(value.source) && ref(value.target)) {
      return { op: value.op, pid: value.pid, startedAt: Number(value.startedAt ?? 0), source: value.source ?? null, target: value.target ?? null }
    }
  } catch {
    // Unreadable: treated as a marker from an unknown run.
  }
  return null
}

/** Whether a process with this id exists; one owned by another user (EPERM) counts as running. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Holds SIGINT, SIGTERM and SIGHUP while the store is being changed; a held signal is reported once and the run finishes. */
async function uninterrupted<T>(ctx: Context, run: () => Promise<T>): Promise<T> {
  const hold = (): void => ctx.log('the conversion is changing memory.db and cannot stop halfway; it finishes or puts the original back first')
  for (const signal of SIGNALS) process.on(signal, hold)
  try {
    return await run()
  } finally {
    for (const signal of SIGNALS) process.off(signal, hold)
  }
}

/** Creates the marker, never over one that is there: that one is another run's journal, and its only record. */
function createMarker(ctx: Context, op: Op): void {
  if (createMaintenanceMarker(ctx.path, journalFor(op))) return
  requireNoRun(ctx)
  throw new Refusal('another kinfold run was changing memory.db a moment ago; run this again')
}

/** The checks from before the prompts, again under the marker: another run may have finished while this one waited for the person. */
function requireUnchanged(ctx: Context, from: string | null): void {
  requireFile(ctx, from === null ? 'plain' : 'encrypted')
  if (from === null) return
  try {
    openEncrypted(ctx.path, from, { readonly: true }).close()
  } catch (error: unknown) {
    // Anything but a wrong key (a lock, say) is the conversion's to wait for or report.
    if (error instanceof SqliteError && error.kind === 'bad_key') {
      throw new Refusal(`the key this run read from ${ctx.store.place} does not open memory.db; nothing changed. Run this again, or kinfold key recover if it still does not open`)
    }
  }
}

/** Stop, journal, check again, prepare, convert, finish, unjournal, start. */
async function converting(ctx: Context, op: Op, from: string | null, to: string | null, prepare: () => void): Promise<void> {
  const daemon = await stopDaemon(ctx)
  // False while the marker there, if any, is another run's.
  let removeMarker = false
  try {
    createMarker(ctx, op)
    removeMarker = true
    await uninterrupted(ctx, async () => {
      let result: ReturnType<typeof convertStore>
      try {
        requireUnchanged(ctx, from)
        prepare()
        result = await convertWhenFree(ctx, from, to)
      } catch (error: unknown) {
        if (error instanceof ConvertError && error.stage === 'restore') {
          // The original may be only in the backup: no key goes, and the marker stays for kinfold key resume.
          removeMarker = false
          throw error
        }
        undo(ctx, op, to)
        if (error instanceof ConvertError && error.stage === 'lock') {
          const held = await holders(ctx)
          throw new Refusal(`${error.message}${held === '' ? '' : `\n  held by: ${held}\n  close those agent sessions (their MCP servers keep memory.db open), then run this again`}`)
        }
        throw error
      }
      ctx.log(`converted ${result.rows} rows in ${result.tables} tables (${result.ms} ms); every count matched`)
      try {
        finish(ctx, op)
      } catch (error: unknown) {
        removeMarker = false
        throw new Refusal(`memory.db was converted, but ${stranded(ctx, op)} (${errorMessage(error)})`)
      }
    })
  } finally {
    if (removeMarker) rmSync(maintenancePath(ctx.path), { force: true })
    await startDaemon(ctx, daemon)
  }
}

/** A restore's journal names a live run unless that run gave up and left the marker for resume. */
function restoreRunning(journal: RestoreJournal | UndoJournal): boolean {
  return journal.abandoned !== true && journal.pid !== process.pid && isProcessAlive(journal.pid)
}

function requireNoRun(ctx: Context): void {
  if (!existsSync(maintenancePath(ctx.path))) return
  const restore = readRestoreJournal(ctx.path)
  if (restore !== null) {
    throw new Refusal(restoreRunning(restore) ? `a kinfold restore is running (pid ${restore.pid}); wait for it` : 'a kinfold restore was cut short; run kinfold key resume first')
  }
  const undo = readUndoJournal(ctx.path)
  if (undo !== null) {
    throw new Refusal(restoreRunning(undo) ? `a kinfold restore --undo is running (pid ${undo.pid}); wait for it` : 'a kinfold restore --undo was cut short; run kinfold key resume first')
  }
  const journal = readJournal(ctx.path)
  if (journal !== null && isProcessAlive(journal.pid) && journal.pid !== process.pid) throw new Refusal(`a kinfold ${journal.op} is running (pid ${journal.pid}); wait for it`)
  throw new Refusal(`a kinfold ${journal?.op ?? 'encrypt, decrypt or rekey'} was cut short; run kinfold key resume first`)
}

function requireState(ctx: Context, want: 'plain' | 'encrypted'): void {
  requireNoRun(ctx)
  requireFile(ctx, want)
}

function requireFile(ctx: Context, want: 'plain' | 'encrypted'): void {
  if (existsSync(foundBackupPath(ctx.path))) throw new Refusal(`${foundBackupPath(ctx.path)} is left from a run that was cut short; run kinfold key resume first`)
  const state = fileState(ctx.path)
  if (state === want) return
  if (state === 'new') throw new Refusal(`${ctx.path} does not exist yet`)
  throw new Refusal(want === 'plain' ? 'memory.db is already encrypted' : 'memory.db is not encrypted; kinfold encrypt converts it')
}

function requireInteractive(ctx: Context, why: string): void {
  if (!ctx.env.io.interactive) throw new Refusal(`${why} needs a terminal`)
}

/** A recovery code is a secret: it must reach a terminal, never a pipe or a file that stdout may point at. */
function requireSecretOutput(ctx: Context, why: string): void {
  requireInteractive(ctx, why)
  if (ctx.env.io.printsToTerminal === false) throw new Refusal(`${why} needs a terminal on stdout, not a pipe or a file`)
}

function readKey(ctx: Context): string {
  const key = ctx.keys.read()
  if (key === null) throw new Refusal(`${ctx.store.place} has no ${DB_KEY_REF}; restore it with kinfold key recover`)
  return key
}

/** Where each OS can keep old blocks of a deleted file. */
const OLD_BLOCK_PLACES: Readonly<Record<OsName, string>> = {
  macos: 'an SSD, APFS snapshots or Time Machine',
  linux: 'an SSD, filesystem snapshots or backups',
  windows: 'an SSD, Volume Shadow Copies or File History',
}

async function encrypt(ctx: Context): Promise<void> {
  requireState(ctx, 'plain')
  requireSecretOutput(ctx, 'kinfold encrypt shows a recovery code and')
  const replaces = ctx.store.exists(DB_KEY_REF)
  if (replaces) {
    const typed = await ctx.env.io.ask(`${capitalized(ctx.store.place)} already holds ${DB_KEY_REF}, which may open an older encrypted copy of memory.db. Type replace to give this store a new key: `)
    if (typed.trim() !== 'replace') throw new Refusal(`nothing changed; ${DB_KEY_REF} is kept`)
  }
  ctx.log(`kinfold encrypt converts memory.db to an encrypted file (ChaCha20-Poly1305), with its key in ${ctx.store.place}.`)
  ctx.log(`The plaintext backup it takes is deleted afterwards, but ${OLD_BLOCK_PLACES[platformOf(ctx.env).os]} may keep old blocks; full-disk encryption (${diskCheckOf(ctx.env).name}) covers those.`)
  const key = newDbKey()
  if (!(await confirmCode(ctx, encodeRecoveryCode(key)))) throw new Refusal('those were not the last two groups; nothing changed')
  await encryptingWith(ctx, key, replaces)
}

/** On a terminal a conversion runs under a spinner, which ends on the line that says how it went. */
async function underSpinner(ctx: Context, label: string, run: () => Promise<void>): Promise<void> {
  const busy = ctx.env.ui?.busy(label)
  try {
    await run()
    busy?.done()
  } catch (error: unknown) {
    busy?.fail()
    throw error
  }
}

/** `replaces`: the person agreed to give up the db-key that was there. */
async function encryptingWith(ctx: Context, key: string, replaces: boolean): Promise<void> {
  await underSpinner(ctx, 'encrypting memory.db', async () => {
    await converting(ctx, 'encrypt', null, key, () => {
      if (!replaces && ctx.store.exists(DB_KEY_REF)) throw new Refusal(encryptKeyExists(ctx.store))
      storeKey(ctx, DB_KEY_REF, key)
    })
    ctx.log('memory.db is encrypted.')
  })
}

export function encryptKeyExists(store: Pick<KeyStore, 'place'>): string {
  return `${store.place} already holds ${DB_KEY_REF}, which may open an older encrypted copy of memory.db; nothing changed. Run kinfold encrypt, which asks before replacing it`
}

// Describing never runs `security`, so this store only lends its wording.
function noCommand(): never {
  throw new Error('the Keychain wording runs no command')
}
const KEYCHAIN_WORDS: Pick<KeyStore, 'place'> = createKeychainStore(securityCliApi(noCommand), noCommand)

/** The Keychain's wording, which macOS prints. */
export const ENCRYPT_KEY_EXISTS = encryptKeyExists(KEYCHAIN_WORDS)

/**
 * The install's encrypt: the recovery code of `key` was shown and confirmed
 * already. An entry already in the key store may open an older encrypted copy,
 * and replacing it was never asked here, so that is refused, pointing to
 * `kinfold encrypt`, which asks. Throws with the reason; nothing is printed
 * that holds the key or its code.
 */
export async function encryptWithKey(env: InstallEnv, key: string): Promise<void> {
  const ctx = context(env)
  requireState(ctx, 'plain')
  if (ctx.store.exists(DB_KEY_REF)) throw new Refusal(encryptKeyExists(ctx.store))
  await encryptingWith(ctx, key, false)
}


/** The install's decrypt: the person confirmed it already. */
export async function decryptConfirmed(env: InstallEnv): Promise<void> {
  const ctx = context(env)
  requireState(ctx, 'encrypted')
  await decryptingWith(ctx, readKey(ctx))
}

async function decryptingWith(ctx: Context, key: string): Promise<void> {
  await underSpinner(ctx, 'decrypting memory.db', async () => {
    await converting(ctx, 'decrypt', key, null, () => {})
    ctx.log('memory.db is plaintext.')
  })
}

async function rekey(ctx: Context): Promise<void> {
  requireState(ctx, 'encrypted')
  requireSecretOutput(ctx, 'kinfold rekey shows a new recovery code and')
  const old = readKey(ctx)
  const key = newDbKey()
  ctx.log('kinfold rekey gives memory.db a new key. The old key and the old recovery code stop working.')
  if (!(await confirmCode(ctx, encodeRecoveryCode(key)))) throw new Refusal('those were not the last two groups; nothing changed')
  await underSpinner(ctx, 'giving memory.db a new key', async () => {
    await converting(ctx, 'rekey', old, key, () => storeKey(ctx, DB_KEY_NEXT_REF, key))
    ctx.log('memory.db has a new key.')
  })
}

async function decrypt(ctx: Context): Promise<void> {
  requireState(ctx, 'encrypted')
  requireInteractive(ctx, 'kinfold decrypt asks you to confirm and')
  const key = readKey(ctx)
  const typed = await ctx.env.io.ask(`kinfold decrypt stores memory.db in plaintext again and deletes its ${ctx.store.kind === 'keychain' ? 'Keychain key' : `key from ${ctx.store.place}`}. Type decrypt to go on: `)
  if (typed.trim() !== 'decrypt') throw new Refusal('nothing changed')
  await decryptingWith(ctx, key)
}

async function showRecovery(ctx: Context): Promise<void> {
  requireSecretOutput(ctx, 'kinfold key show-recovery prints a secret, so it')
  if (fileState(ctx.path) !== 'encrypted') throw new Refusal('memory.db is not encrypted; there is no recovery code')
  ctx.log(`recovery code: ${encodeRecoveryCode(readKey(ctx))}`)
}

/** The run that was cut short and left an encrypted store or backup behind, which a recovery code may open; null when there is none, or it is alive or unknown. */
function cutShortRun(ctx: Context): Journal | null {
  const journal = readJournal(ctx.path)
  if (journal === null || (isProcessAlive(journal.pid) && journal.pid !== process.pid)) return null
  return [ctx.path, foundBackupPath(ctx.path)].some((path) => fileState(path) === 'encrypted') ? journal : null
}

/**
 * The key a cut-short run lost, given back. A store that opens with it and
 * passes its checks is whole, whichever side of the run it is on, so nothing
 * is left to finish. When only the backup opens, resume decides as usual.
 */
async function recoverCutShort(ctx: Context, journal: Journal, key: string): Promise<void> {
  const backup = foundBackupPath(ctx.path)
  const opens = (path: string): boolean => fileState(path) === 'encrypted' && checkedCounts(path, key) !== null
  if (opens(ctx.path)) {
    putBackKey(ctx, key)
    rmSync(backup, { force: true })
    rmSync(maintenancePath(ctx.path), { force: true })
    ctx.log(`the ${journal.op} that was cut short is settled: memory.db opens with this key and passed its checks`)
    await startIfStopped(ctx)
    return
  }
  if (journal.source !== DB_KEY_REF || !opens(backup)) throw new Refusal(CODE_OPENS_NOTHING)
  storeKey(ctx, DB_KEY_REF, key)
  await resume(ctx)
}

const CODE_OPENS_NOTHING = 'that recovery code does not open memory.db; nothing changed'

function putBackKey(ctx: Context, key: string): void {
  storeKey(ctx, DB_KEY_REF, key)
  if (ctx.store.exists(DB_KEY_NEXT_REF)) ctx.store.delete(DB_KEY_NEXT_REF)
  ctx.log(`the key is back in ${ctx.store.place} as ${DB_KEY_REF}; restart the daemon if it is down`)
}

async function recover(ctx: Context): Promise<void> {
  const recoverable = (): Journal | null => {
    const cutShort = cutShortRun(ctx)
    if (cutShort === null) requireState(ctx, 'encrypted')
    return cutShort
  }
  recoverable()
  const input = ctx.env.io.interactive ? await ctx.env.io.askSecret('Recovery code: ') : await ctx.env.io.readStdin()
  let key: string
  try {
    key = decodeRecoveryCode(input)
  } catch (error: unknown) {
    throw new Refusal(error instanceof RecoveryCodeError ? error.message : 'the recovery code could not be read')
  }
  // Looked at again: another run may have settled this one, or begun, while the code was typed.
  const cutShort = recoverable()
  if (cutShort !== null) return recoverCutShort(ctx, cutShort, key)
  try {
    openEncrypted(ctx.path, key, { readonly: true }).close()
  } catch {
    throw new Refusal(CODE_OPENS_NOTHING)
  }
  putBackKey(ctx, key)
}

/**
 * Finishes or undoes a run that was cut short, from what is on disk. A
 * leftover backup is the original: if memory.db opens with the target key and
 * every count matches the backup, the run had finished, so the backup goes
 * and the last step is redone; otherwise the backup is put back. With no
 * backup, the run either had not started changing the file or had finished.
 * A backup that does not open was cut short itself: it goes only when
 * memory.db is proved to be as it was before the run.
 * When the file opens with neither key, nothing is deleted.
 */
async function resume(ctx: Context): Promise<void> {
  const marker = maintenancePath(ctx.path)
  const backup = foundBackupPath(ctx.path)
  if (!existsSync(marker) && !existsSync(backup)) {
    ctx.log(sweepStaged(ctx.env.dataDir)
      ? 'removed the copy of a backup that a restore cut short had left; memory.db was not touched'
      : 'nothing to resume: no kinfold encrypt, decrypt, rekey or restore was cut short')
    return
  }
  const journal = readJournal(ctx.path)
  if (journal !== null && isProcessAlive(journal.pid) && journal.pid !== process.pid) throw new Refusal(`a kinfold ${journal.op} is still running (pid ${journal.pid}); wait for it`)
  if (journal === null) {
    throw new Refusal(`${marker} does not say which run it belongs to; if memory.db opens (kinfold status), remove ${marker}${existsSync(backup) ? ` and keep ${backup} until you have checked it` : ''}`)
  }
  // The source entry is gone when the run stopped inside its last step: decrypt deletes it there, and a
  // rekey on the Keychain deletes it to write the new one. Only what must open the original needs it.
  const source = journal.source === null ? null : ctx.store.get(journal.source)
  /** memory.db is still held as it was before the run, opens with the old key and passes its checks. */
  const untouched = (): boolean =>
    !(journal.source !== null && source === null) && fileState(ctx.path) === (journal.source === null ? 'plain' : 'encrypted') && checkedCounts(ctx.path, source) !== null
  // The target entry is gone once a rekey's last step ran; then nothing can be in the converted state under it.
  const target = journal.target === null ? null : ctx.store.get(journal.target)
  const converted = journal.target !== null && target === null ? null : checkedCounts(ctx.path, target)
  if (existsSync(backup)) {
    // Without its key the backup cannot be read, which is not the same as a plaintext one.
    const original = journal.source !== null && source === null ? null : checkedCounts(backup, source)
    if (original === null) {
      // The conversion touches memory.db only once its backup is whole, so a part copy beside an intact store is a run
      // killed while copying. With any doubt about the store, that copy may be all there is, and it stays.
      if (!untouched()) throw new Refusal(`${backup} does not open with the old key; nothing was changed. Keep it, and run kinfold key recover if memory.db does not open`)
      rmSync(backup, { force: true })
      undo(ctx, journal.op)
      ctx.log(`the ${journal.op} had not changed memory.db; it is as it was, and the unfinished backup is removed`)
    } else if (converted !== null && sameCounts(original, converted)) {
      rmSync(backup, { force: true })
      finish(ctx, journal.op)
      ctx.log(`the ${journal.op} had finished; its backup is removed`)
    } else {
      restoreBackup(ctx.path, backup)
      undo(ctx, journal.op)
      ctx.log(`the ${journal.op} had not finished; memory.db is back as it was`)
    }
  } else if (converted !== null && fileState(ctx.path) === (journal.target === null ? 'plain' : 'encrypted')) {
    finish(ctx, journal.op)
    ctx.log(`the ${journal.op} had finished; its last step is done now`)
  } else if (untouched()) {
    undo(ctx, journal.op)
    ctx.log(`the ${journal.op} had not changed memory.db; it is as it was`)
  } else {
    throw new Refusal('memory.db opens with neither key; nothing was deleted. Run kinfold key recover with your recovery code')
  }
  rmSync(marker, { force: true })
  await startIfStopped(ctx)
}

/** A run stops the service first, so one that was cut short left it stopped. */
async function startIfStopped(ctx: Pick<Context, 'env' | 'log'>): Promise<void> {
  const service = managedServiceOf(ctx.env)
  if (service !== null && service.isConfigured() && !(await service.isRunning())) await startDaemon(ctx, { restart: true })
}

/**
 * `kinfold key resume` when the marker is a restore's. It needs no key store
 * of its own: a plaintext backup restores where there is none.
 */
async function resumeRestoreRun(env: InstallEnv, journal: RestoreJournal | UndoJournal): Promise<void> {
  const what = journal.op === 'restore' ? 'restore' : 'restore --undo'
  if (restoreRunning(journal)) throw new Refusal(`a kinfold ${what} is still running (pid ${journal.pid}); wait for it`)
  const input = { dataDir: env.dataDir, keyStore: keyStoreOf(env), log: env.out }
  if (journal.op === 'restore') resumeRestore(input)
  else resumeUndo({ ...input, now: env.now })
  await startIfStopped({ env, log: env.out })
}

const RUN: Record<KeyCommand, (ctx: Context) => Promise<void>> = {
  encrypt,
  decrypt,
  rekey,
  'show-recovery': showRecovery,
  recover,
  resume,
}

/** The commands that show or change the database key, with what macOS tells the person each one is about to do. */
export const OWNER_CHECK_REASONS: Readonly<Partial<Record<KeyCommand, string>>> = {
  'show-recovery': 'show the Kinfold recovery code (kinfold key show-recovery)',
  recover: 'replace the Kinfold database key from a recovery code (kinfold key recover)',
  encrypt: 'encrypt the Kinfold memory database and make its key (kinfold encrypt)',
  decrypt: 'decrypt the Kinfold memory database and delete its key (kinfold decrypt)',
  rekey: 'give the Kinfold memory database a new key (kinfold rekey)',
}

export const AT_THE_MAC = 'run this at the Mac itself; it asks macOS to confirm it is you'

/** Commands that refuse without a terminal anyway, before they read a key; the dialog would be shown for nothing. */
const TERMINAL_ONLY: ReadonlySet<KeyCommand> = new Set(['show-recovery', 'encrypt', 'decrypt', 'rekey'])

/** macOS: confirms the person before a key command, ahead of anything it reads. */
async function confirmOwner(env: InstallEnv, command: KeyCommand): Promise<'go' | 'denied' | Refusal> {
  const reason = OWNER_CHECK_REASONS[command]
  if (reason === undefined || platformOf(env).os !== 'macos') return 'go'
  if (TERMINAL_ONLY.has(command) && !env.io.interactive) return 'go'
  if (remoteSession(env.envVars ?? {})) return new Refusal(AT_THE_MAC)
  const verdict = await env.ownerCheck(reason)
  if (verdict === 'confirmed') return 'go'
  return verdict === 'denied' ? 'denied' : new Refusal(AT_THE_MAC)
}

export async function runKeyCommand(env: InstallEnv, command: KeyCommand): Promise<number> {
  try {
    const owner = await confirmOwner(env, command)
    // A cancelled confirmation prints and changes nothing.
    if (owner === 'denied') return EXIT_FAILED
    if (owner instanceof Refusal) throw owner
    const dbPath = join(env.dataDir, DB_FILE)
    const restore = command === 'resume' ? (readRestoreJournal(dbPath) ?? readUndoJournal(dbPath)) : null
    if (restore !== null) await resumeRestoreRun(env, restore)
    else await RUN[command](context(env))
    return EXIT_OK
  } catch (error: unknown) {
    // Ctrl-C at a question is the person stopping, not a failure: the frame ends the run with 130.
    if (error instanceof PromptCancelled) throw error
    ;(env.ui?.error ?? env.out)(error instanceof Refusal || error instanceof ConvertError || error instanceof BackupError ? `kinfold ${command}: ${error.message}` : `kinfold ${command}: failed (${errorMessage(error)})`)
    return EXIT_FAILED
  }
}

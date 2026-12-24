// Daemon entry: `bun src/controllers/daemon/main.ts`. The umask goes first so the
// database, WAL, SHM and spool files are born owner-only, before any open.

import { deprecationLines, readEnv } from '../../system/env-names'
import { type RunnerDeps, createCliRunner, runnerFactory } from '../../resources/observer/runners'
import { createSafetyGate } from '../../resources/observer/safety-gate'
import { OPENROUTER_CREDENTIAL_REF } from '../../resources/observer/settings'
import { type CredentialProvider, DB_KEY_REF, KEYCHAIN_SERVICE } from '../../resources/secrets/credentials'
import { HMAC_MASTER_REF } from '../../resources/secrets/hmac-keys'
import { KeychainApprovalError } from '../../resources/secrets/stores/keychain'
import { keychainAccounts, lockedAccounts } from '../../resources/secrets/stores/keychain-migrate'
import { daemonSecrets } from '../../resources/observer/daemon-secrets'
import { processKeyStoreDeps } from '../../resources/secrets/key-store-record'
import { resolveDataDir } from '../../resources/store/data-dir'
import { applyDataDirFlag } from '../../resources/store/data-dir-flag'
import type { Database } from '../../resources/sqlite/types'
import { type EmbedderSet, embeddersFor } from '../../resources/vectors/embedders'
import { VERSION } from '../../system/version'
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, writeSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parsePort, startDaemon } from './daemon'
import { SHUTDOWN_SIGNALS, parseDaemonArgs } from './daemon-args'
import { applyServicePath } from '../install/service/service-path'
import { requireDirect } from '../../system/http/direct'
import { currentPlatform, osOf } from '../../system/platform/platform'
import { installedProgramPath, isCompiledProgram } from '../../resources/install-plan/entry'
import { logLine } from './log-line'
import { parseIdleMs, parseMaxWaitMs } from './observer-scheduler'

const OWNER_ONLY_UMASK = 0o077

/**
 * The embedders from the store's settings, at each core start. The OpenRouter
 * key is read then and again after a 401; a keychain error counts as no key,
 * not a failed start.
 */
function embeddersFrom(credentials: CredentialProvider): (db: Database) => EmbedderSet {
  return (db) => embeddersFor(db, { openRouterKey: () => credentials.get(OPENROUTER_CREDENTIAL_REF) }, Date.now())
}

/** The path with its symlinks followed; as written when it does not exist, so a missing program never matches by accident of spelling. */
function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/**
 * The program an automatic update replaces and restarts, when this daemon is
 * that program: compiled, and running from <dataDir>/bin. A checkout, or a
 * copy started from somewhere else, would not be the file `kinfold update`
 * puts in place, so it never updates itself.
 */
export function autoUpdateProgram(compiled: boolean, execPath: string, dataDir: string, platform: string): string | null {
  if (!compiled) return null
  // By real path: the OS reports the running program's, while the service may name the folder through a symlink.
  const installed = realPath(installedProgramPath(dataDir, platform))
  const running = realPath(execPath)
  // Windows paths differ in case between the task XML and what the OS reports.
  const same = osOf(platform) === 'windows' ? installed.toLowerCase() === running.toLowerCase() : installed === running
  return same ? installed : null
}

const LOG_FILE_MODE = 0o600

/** Writes a finished log line to stderr, and to the --log-file when one is open. */
type LogSink = (line: string) => void

const stderrSink: LogSink = (line) => {
  process.stderr.write(line)
}

const LOG_DIR_MODE = 0o700

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/**
 * Opened once, append-only, owner-only; a write that fails never stops the
 * daemon. The folder is made when missing, since a service with no console
 * has nowhere else to say why it could not start. A symlink is refused, so
 * the mode change can never land on another file.
 */
export function fileSink(path: string): { sink: LogSink; close: () => void } {
  mkdirSync(dirname(path), { recursive: true, mode: LOG_DIR_MODE })
  if (isSymlink(path)) throw new Error(`kinfold daemon: --log-file ${path} is a symlink; refused`)
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), LOG_FILE_MODE)
  if (!fstatSync(fd).isFile()) {
    closeSync(fd)
    throw new Error(`kinfold daemon: --log-file ${path} is not a regular file; refused`)
  }
  fchmodSync(fd, LOG_FILE_MODE)
  return {
    sink: (line) => {
      process.stderr.write(line)
      try {
        writeSync(fd, line)
      } catch {
        // stderr still has the line.
      }
    },
    close: () => closeSync(fd),
  }
}

function fail(sink: LogSink, message: string): never {
  sink(logLine(message))
  process.exit(1)
}

/**
 * The first key the daemon needs that macOS will not hand over without the
 * user's yes (a program changed outside kinfold update), or null. Keychain
 * dialogs are off in the daemon, so the read fails at once.
 */
export function keychainApprovalNeeded(credentials: CredentialProvider): string | null {
  for (const ref of [DB_KEY_REF, HMAC_MASTER_REF]) {
    try {
      credentials.get(ref)
    } catch (error: unknown) {
      if (error instanceof KeychainApprovalError) return ref
    }
  }
  return null
}

function untilSignal(): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      for (const signal of SHUTDOWN_SIGNALS) process.off(signal, done)
      resolve()
    }
    for (const signal of SHUTDOWN_SIGNALS) process.on(signal, done)
  })
}

/** Resolves on the first of SHUTDOWN_SIGNALS once the daemon has stopped, and takes its listeners back off. */
function untilShutdown(daemon: ReturnType<typeof startDaemon>, sink: LogSink): Promise<void> {
  return new Promise<void>((resolve) => {
    let stopping = false
    const listeners = SHUTDOWN_SIGNALS.map((signal) => {
      const listener = (): void => shutdown(signal)
      process.on(signal, listener)
      return [signal, listener] as const
    })
    function shutdown(signal: NodeJS.Signals): void {
      if (stopping) return
      stopping = true
      sink(logLine(`${signal}, shutting down`))
      daemon.stop().then(
        () => {
          for (const [name, listener] of listeners) process.off(name, listener)
          resolve()
        },
        (error: unknown) => fail(sink, `shutdown failed: ${error instanceof Error ? error.message : String(error)}`),
      )
    }
  })
}

/** The daemon entry when `kinfold daemon` runs it; `argv` is what follows the subcommand (daemon-args.ts lists the flags). */
export async function runDaemon(argv: readonly string[]): Promise<void> {
  process.umask(OWNER_ONLY_UMASK)
  let sink = stderrSink
  let closeLog = (): void => {}
  let daemon: ReturnType<typeof startDaemon>
  try {
    const args = parseDaemonArgs(applyDataDirFlag(argv))
    if (args.logFile !== null) {
      const file = fileSink(args.logFile)
      sink = file.sink
      closeLog = file.close
    }
    for (const line of deprecationLines(process.env)) sink(logLine(line))
    const dataDir = resolveDataDir()
    // Before anything spawns an observer: the scheduled task gave this process the registry PATH only.
    applyServicePath(dataDir, process.env, currentPlatform().os)
    const keyStoreDeps = processKeyStoreDeps(dataDir)
    const { credentials, dbKeys, keyStore } = daemonSecrets(dataDir, keyStoreDeps)
    const blocked = keychainApprovalNeeded(credentials)
    if (blocked !== null) {
      // Exiting would have the service start it again every few seconds; it waits, said once, until install or update restarts it.
      sink(logLine(`keychain: needs approval for ${blocked} (run kinfold update or kinfold install in a terminal); the daemon waits and serves nothing until then`))
      await untilSignal()
      closeLog()
      return
    }
    const runnerDeps: RunnerDeps = { dataDir, credentials }
    const platform = currentPlatform()
    const program = autoUpdateProgram(isCompiledProgram(), process.execPath, dataDir, platform.node)
    const needsTerminal = (): boolean => platform.os === 'macos' && lockedAccounts(keyStoreDeps.keychain, KEYCHAIN_SERVICE, keychainAccounts()).length > 0
    daemon = startDaemon({
      ...(program !== null ? { autoUpdate: { program, os: platform.os, needsTerminal } } : {}),
      dataDir,
      port: args.port ?? parsePort(readEnv(process.env, 'PORT')),
      version: VERSION,
      log: (line) => sink(logLine(line)),
      keychain: credentials,
      dbKeys,
      keyStore,
      vectors: { embedders: embeddersFrom(credentials) },
      observer: {
        runnerFor: runnerFactory(runnerDeps),
        cliRunnerFor: (settings) => createCliRunner(settings, runnerDeps),
        safety: (db, log) => createSafetyGate({ db, cliRunnerFor: (settings) => createCliRunner(settings, runnerDeps), log }),
        credentials,
        schedule: {
          sessionIdleMs: parseIdleMs(readEnv(process.env, 'SESSION_IDLE_MS')),
          maxWaitMs: parseMaxWaitMs(readEnv(process.env, 'OBSERVER_MAX_WAIT_MS')),
        },
      },
    })
  } catch (error: unknown) {
    fail(sink, `failed to start: ${error instanceof Error ? error.message : String(error)}`)
  }

  // The server stays up until a stop signal arrives. The caller exits after
  // this resolves, so a `kinfold daemon` process never tears down its own server.
  await untilShutdown(daemon, sink)
  closeLog()
}

if (import.meta.main) {
  requireDirect()
  await runDaemon(process.argv.slice(2))
  process.exit(0)
}

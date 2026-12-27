// `kinfold import claude-mem`: adds the memory claude-mem has on this computer
// to Kinfold's. claude-mem's files are only read.
//   kinfold import claude-mem [<db>]                  find, show, ask, import
//   kinfold import claude-mem [<db>] --plan <file>    write where each project
//   kinfold import claude-mem [<db>] --apply <file>   goes, to edit, then use it
//   kinfold import claude-mem --undo                  remove what was imported
// Everything that can refuse does so before the daemon is stopped. With it
// stopped: a backup of the memory there is, then the rows in batches. Ctrl-C
// ends the run between two batches, and the daemon is always started again.

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { BackupError } from '../../resources/backup/archive'
import { DEFAULT_MAX_FIELD_CHARS } from '../../resources/capture/prepare'
import type { Parsed } from '../../resources/context/types'
import { type ApplyReport, SourceChanged, applyMapping, knownProject } from '../../resources/import-claude-mem/apply'
import { type Mapping, type MappingEntry, parseMapping, planMapping } from '../../resources/import-claude-mem/plan'
import { type ClaudeMem, type CmCounts, openClaudeMem } from '../../resources/import-claude-mem/read'
import { countImported, undoImport } from '../../resources/import-claude-mem/undo'
import { type InstallEnv, errorMessage } from '../../resources/install-plan/env'
import { dbKeyStoreOf } from '../../resources/sqlite/keys'
import { maintenancePath, openStoreFile } from '../../resources/sqlite/open'
import type { Database } from '../../resources/sqlite/types'
import { DATA_DIR_MODE, DATA_FILE_MODE, DB_FILE } from '../../resources/store/data-dir'
import { openStore } from '../../resources/store/db'
import { loadMarkerKey } from '../../resources/store/hmac-key'
import { DAEMON_GIT_TIMEOUT_MS, gitRunnerWithTimeout } from '../../resources/store/project-key'
import { isRecord } from '../../system/contract/event'
import { BackupRefusal, CUT_SHORT, backupFromStore } from '../install/backup-cli'
import { EXIT_FAILED, EXIT_OK } from '../install/install'
import { keyStoreOf } from '../install/key-store-choice'
import { EXIT_CANCELLED } from '../install/prompt/frame'
import { PromptCancelled } from '../install/prompt/prompts'
import { DaemonNotStopped, startDaemon, stopDaemon } from '../install/service/pause'
import { acquireUpdateLock, updateLockHolder } from '../update/lock'

export type ImportArgs =
  | { command: 'run'; db: string | null; yes: boolean }
  | { command: 'plan'; db: string | null; mapping: string }
  | { command: 'apply'; db: string | null; mapping: string; yes: boolean }
  | { command: 'undo'; yes: boolean }

export interface ImportDeps {
  /** Progress lines; default the spinner on a terminal, stderr elsewhere, so stdout stays the report. */
  progress?: (line: string) => void
}

const IMPORT_USAGE = 'usage: kinfold import claude-mem [<db>] [--yes] | [<db>] --plan <file> | [<db>] --apply <file> [--yes] | --undo [--yes]'
const CLAUDE_MEM_DB = 'claude-mem.db'
const CLAUDE_MEM_DIR_VAR = 'CLAUDE_MEM_DATA_DIR'
const SHOWN_PROJECTS = 15
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

class Refusal extends Error {}

/** Null when argv is not an import command. */
export function parseImportArgs(argv: readonly string[]): Parsed<ImportArgs> | null {
  if (argv[0] !== 'import') return null
  const usage = { ok: false, error: IMPORT_USAGE } as const
  if (argv[1] !== 'claude-mem') return usage
  const paths: string[] = []
  const flags = new Map<string, string>()
  const words = argv.slice(2)
  for (let at = 0; at < words.length; at++) {
    const word = words[at]!
    if (!word.startsWith('--')) {
      paths.push(word)
      continue
    }
    if (flags.has(word)) return usage
    if (word === '--plan' || word === '--apply') {
      const file = words[++at]
      if (file === undefined || file.startsWith('--')) return usage
      flags.set(word, file)
    } else if (word === '--yes' || word === '--undo') flags.set(word, '')
    else return usage
  }
  const yes = flags.has('--yes')
  const db = paths[0] ?? null
  const plan = flags.get('--plan')
  const apply = flags.get('--apply')
  const undo = flags.has('--undo')
  if (paths.length > 1 || [plan !== undefined, apply !== undefined, undo].filter(Boolean).length > 1) return usage
  if (undo) return db === null ? { ok: true, value: { command: 'undo', yes } } : usage
  if (plan !== undefined) return yes ? usage : { ok: true, value: { command: 'plan', db, mapping: plan } }
  if (apply !== undefined) return { ok: true, value: { command: 'apply', db, mapping: apply, yes } }
  return { ok: true, value: { command: 'run', db, yes } }
}

const n = (value: number): string => value.toLocaleString('en')
const plural = (count: number, one: string, many: string): string => `${n(count)} ${count === 1 ? one : many}`
const memories = (count: number): string => plural(count, 'memory', 'memories')

// ---- Finding and reading claude-mem ----------------------------------------

/** The folder claude-mem's own settings name; null when it has none or they cannot be read. */
function settingsDir(home: string): string | null {
  try {
    const settings: unknown = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))
    const dir = isRecord(settings) ? settings[CLAUDE_MEM_DIR_VAR] : undefined
    return typeof dir === 'string' && dir !== '' ? dir : null
  } catch {
    return null
  }
}

/** Where claude-mem keeps its database, looked for in the order claude-mem itself uses. */
function databaseOf(env: InstallEnv, given: string | null): string {
  if (given !== null) return resolve(env.cwd, given)
  const home = join(env.homeDir, '.claude-mem')
  const dir = env.envVars?.[CLAUDE_MEM_DIR_VAR] || settingsDir(home) || home
  return join(dir.startsWith('~/') ? join(env.homeDir, dir.slice(2)) : resolve(env.homeDir, dir), CLAUDE_MEM_DB)
}

async function withClaudeMem<T>(env: InstallEnv, given: string | null, use: (mem: ClaudeMem, path: string) => Promise<T>): Promise<T> {
  const path = databaseOf(env, given)
  if (!existsSync(path)) throw new Refusal(`no claude-mem database at ${path}${given === null ? '; if yours is somewhere else, give its path: kinfold import claude-mem <path>' : ''}`)
  const mem = openClaudeMem(path)
  try {
    return await use(mem, path)
  } finally {
    mem.close()
  }
}

function listDir(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return []
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

const planFor = (env: InstallEnv, mem: ClaudeMem, source: string): Mapping =>
  planMapping(mem, { git: gitRunnerWithTimeout(DAEMON_GIT_TIMEOUT_MS), exists: isDir, listDir, now: env.now(), source })

// ---- Kinfold's side ---------------------------------------------------------

const storePath = (env: InstallEnv): string => join(env.dataDir, DB_FILE)

function requireStore(env: InstallEnv): void {
  if (!existsSync(storePath(env))) throw new Refusal(`there is no Kinfold memory in ${env.dataDir} yet; run kinfold install first`)
  if (existsSync(maintenancePath(storePath(env)))) throw new Refusal(CUT_SHORT)
}

/** A look at the store beside the running daemon, before anything is asked or stopped. */
function peek<T>(env: InstallEnv, look: (db: Database) => T): T {
  const db = openStoreFile(storePath(env), { readonly: true, keys: dbKeyStoreOf(keyStoreOf(env)) })
  try {
    return look(db)
  } finally {
    db.close()
  }
}

async function withStore<T>(env: InstallEnv, use: (db: Database) => T | Promise<T>): Promise<T> {
  const store = openStore(env.dataDir, { keys: dbKeyStoreOf(keyStoreOf(env)) })
  try {
    return await use(store.db)
  } finally {
    store.db.close()
  }
}

/** Runs with the daemon stopped and started again after, whatever happens. A signal is not acted on here: `stopped` tells the run it came. */
async function withDaemonStopped<T>(env: InstallEnv, run: (stopped: () => boolean) => Promise<T>): Promise<T> {
  // An install or an update would start the daemon under the import; both take this lock too.
  const lock = acquireUpdateLock(env.dataDir)
  if (lock === null) {
    const holder = updateLockHolder(env.dataDir)
    throw new Refusal(`an install, update or another import is running${holder === null ? '' : ` (pid ${holder})`}; wait for it to finish. Nothing was changed`)
  }
  let signalled = false
  const onSignal = (): void => {
    if (!signalled) env.out('stopping; the daemon is started again first')
    signalled = true
  }
  for (const signal of SIGNALS) process.on(signal, onSignal)
  try {
    const daemon = await stopDaemon(env)
    try {
      return await run(() => signalled)
    } finally {
      await startDaemon(env, daemon)
    }
  } finally {
    for (const signal of SIGNALS) process.off(signal, onSignal)
    lock.release()
  }
}

/** True once the person agreed. Without a terminal only --yes agrees. */
async function agreed(env: InstallEnv, yes: boolean, question: string, declined: string): Promise<boolean> {
  if (yes) return true
  if (!env.io.interactive) throw new Refusal('there is no terminal to ask on; run it again with --yes')
  const answer = env.ui === undefined ? (await env.io.ask(`${question} Type yes to go on: `)).trim().toLowerCase() === 'yes' : await env.ui.confirm(question, false)
  if (!answer) env.out(declined)
  return answer
}

// ---- The import -------------------------------------------------------------

/** One line per claude-mem project with memories in it, the largest first. */
function previewLines(db: Database, mapping: Mapping): string[] {
  const line = (entry: MappingEntry): string => {
    const known = knownProject(db, entry.into)
    const name = known === null ? null : db.query<{ name: string }, [string]>('SELECT display_name AS name FROM projects WHERE key = ?').get(known)?.name
    const where = entry.skip ? 'left out, as the file says' : `into ${name ?? entry.into.displayName} (${known === null ? 'new' : 'already in Kinfold'})`
    return `  ${entry.name === '' ? '(no name)' : entry.name}: ${memories(entry.observations)}, ${where}`
  }
  const ordered = mapping.projects.filter((entry) => entry.observations > 0).sort((a, b) => b.observations - a.observations || a.name.localeCompare(b.name))
  const more = ordered.length - SHOWN_PROJECTS
  return [...ordered.slice(0, SHOWN_PROJECTS).map(line), ...(more > 0 ? [`  and ${plural(more, 'more project', 'more projects')}; --plan <file> lists them all`] : [])]
}

function totals(mapping: Mapping): CmCounts {
  const sum = (field: keyof CmCounts): number => mapping.projects.filter((entry) => !entry.skip).reduce((total, entry) => total + entry[field], 0)
  return { sessions: sum('sessions'), prompts: sum('prompts'), observations: sum('observations'), summaries: sum('summaries') }
}

const countsText = (counts: CmCounts): string =>
  `${memories(counts.observations)}, ${plural(counts.summaries, 'summary', 'summaries')}, ${plural(counts.prompts, 'prompt', 'prompts')} and ${plural(counts.sessions, 'session', 'sessions')}`

const TABLE_NAMES = { observations: 'memories', summaries: 'summaries', prompts: 'prompts', sessions: 'sessions' } as const

function reportLines(report: ApplyReport): string[] {
  const lines = (['observations', 'summaries', 'prompts', 'sessions'] as const).flatMap((table) => [
    `${TABLE_NAMES[table]}: ${n(report.imported[table])} added${report.duplicates[table] > 0 ? `, ${n(report.duplicates[table])} already there` : ''}${table === 'summaries' && report.folded > 0 ? `, ${plural(report.folded, 'earlier version', 'earlier versions')} folded into them` : ''}`,
    ...report.skipped.filter((row) => row.table === table).map((row) => `  ${n(row.count)} left out: ${row.reason}`),
  ])
  return [
    ...lines,
    ...(report.redacted > 0 ? [`${plural(report.redacted, 'row', 'rows')} had a secret or a private part taken out before being stored`] : []),
    ...(report.shortened > 0 ? [`${plural(report.shortened, 'row', 'rows')} had a text over ${n(DEFAULT_MAX_FIELD_CHARS)} characters, which was cut there`] : []),
  ]
}

/** A backup of what is there, unless nothing is. */
async function backupFirst(env: InstallEnv): Promise<void> {
  const sessions = peek(env, (db) => db.query<{ n: number }, []>('SELECT count(*) AS n FROM sessions').get()!.n)
  if (sessions === 0) return
  const dir = join(env.dataDir, 'backups')
  mkdirSync(dir, { recursive: true, mode: DATA_DIR_MODE })
  const dest = join(dir, `before-claude-mem-import-${new Date(env.now()).toISOString().replace(/[:.]/g, '-')}.kfb`)
  await backupFromStore(env, dest)
  env.out(`backup of the memory you had: ${dest}`)
}

/** A read that failed because claude-mem had begun writing says that, whatever SQLite made of it. */
async function copied(mem: ClaudeMem, run: Promise<ApplyReport>): Promise<ApplyReport> {
  try {
    return await run
  } catch (error: unknown) {
    throw mem.changed() ? new SourceChanged() : error
  }
}

async function importMapping(env: InstallEnv, deps: ImportDeps, source: string, mapping: Mapping, unlisted: number, yes: boolean): Promise<number> {
  const counts = totals(mapping)
  if (Object.values(counts).every((count) => count === 0)) {
    env.out('there is nothing in it to import')
    return EXIT_OK
  }
  const { lines, earlier } = peek(env, (db) => ({ lines: previewLines(db, mapping), earlier: alreadyImported(db) }))
  for (const line of lines) env.out(line)
  env.out(`in all: ${countsText(counts)}`)
  if (unlisted > 0) env.out(`${plural(unlisted, 'project', 'projects')} in claude-mem ${unlisted === 1 ? 'is' : 'are'} not in the file, and left out`)
  if (earlier !== null) env.out(`an earlier import added ${countsText(earlier)}; what is already there is not added twice`)
  if (!(await agreed(env, yes, 'Import this into Kinfold? The daemon stops while it runs.', 'nothing was imported'))) return EXIT_FAILED
  return withDaemonStopped(env, async (stopped) => {
    const busy = env.ui?.busy('importing')
    const progress = deps.progress ?? ((line: string): void => (busy === undefined ? void process.stderr.write(`${line}\n`) : busy.label(`importing: ${line}`)))
    try {
      await backupFirst(env)
      const report = stopped() ? null : await withClaudeMem(env, source, (mem) => withStore(env, (db) => copied(mem, applyMapping(db, mem, mapping, {
        now: env.now(),
        redact: loadMarkerKey(env.dataDir, env.now()),
        stop: stopped,
        progress: (done, table) => progress(`${TABLE_NAMES[table as keyof CmCounts]} ${n(done)}`),
      }))))
      busy?.done()
      for (const line of report === null ? [] : reportLines(report)) env.out(line)
      if (report === null || report.stopped) {
        env.out('stopped before the end: run the same command again to go on, or kinfold import claude-mem --undo to remove what was added')
        return EXIT_CANCELLED
      }
      env.out('search by words finds them now; search by meaning follows as the daemon works through them')
      env.out('to remove them again: kinfold import claude-mem --undo')
      return EXIT_OK
    } catch (error: unknown) {
      busy?.fail()
      throw error
    }
  })
}

/** What earlier imports added that is still here; null for nothing, as in a store no daemon of this version has opened yet. */
function alreadyImported(db: Database): CmCounts | null {
  if (db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'imported_rows'").get() === null) return null
  const counts = countImported(db)
  return Object.values(counts).some((count) => count > 0) ? counts : null
}

function readMapping(env: InstallEnv, mem: ClaudeMem, file: string): Mapping {
  const path = resolve(env.cwd, file)
  if (!existsSync(path)) throw new Refusal(`no mapping file at ${path}`)
  const parsed = parseMapping(readFileSync(path, 'utf8'), mem)
  if (!parsed.ok) throw new Refusal(parsed.error)
  return parsed.value
}

function writePlan(env: InstallEnv, mem: ClaudeMem, source: string, file: string): number {
  const path = resolve(env.cwd, file)
  if (existsSync(path)) throw new Refusal(`${path} already exists; give a new file, so one you have edited is never overwritten`)
  const mapping = planFor(env, mem, source)
  writeFileSync(path, `${JSON.stringify(mapping, null, 2)}\n`, { flag: 'wx', mode: DATA_FILE_MODE })
  env.out(`wrote ${path}: ${plural(mapping.projects.length, 'project', 'projects')}, each with where it goes and why`)
  env.out('change "into", or set "skip" to true, then run kinfold import claude-mem --apply with the file')
  return EXIT_OK
}

async function undo(env: InstallEnv, yes: boolean): Promise<number> {
  requireStore(env)
  const counts = peek(env, alreadyImported)
  if (counts === null) {
    env.out('there is nothing imported from claude-mem here')
    return EXIT_OK
  }
  env.out(`this removes what was imported from claude-mem: ${countsText(counts)}`)
  env.out('what Kinfold recorded itself stays, and claude-mem is not touched')
  if (!(await agreed(env, yes, 'Remove it? The daemon stops while it runs.', 'nothing was removed'))) return EXIT_FAILED
  return withDaemonStopped(env, async () => {
    const busy = env.ui?.busy('removing what was imported')
    try {
      await withStore(env, (db) => undoImport(db, env.now))
      env.out(`removed ${countsText(counts)}`)
      busy?.done()
      return EXIT_OK
    } catch (error: unknown) {
      busy?.fail()
      throw error
    }
  })
}

export async function runImportCommand(env: InstallEnv, args: ImportArgs, deps: ImportDeps = {}): Promise<number> {
  try {
    if (args.command === 'undo') return await undo(env, args.yes)
    // Closed before the question and opened again for the copy: claude-mem may start or stop while the person reads.
    const found = await withClaudeMem(env, args.db, async (mem, path) => {
      env.out(`claude-mem database: ${path}`)
      if (args.command === 'plan') return writePlan(env, mem, path, args.mapping)
      requireStore(env)
      const mapping = args.command === 'apply' ? readMapping(env, mem, args.mapping) : planFor(env, mem, path)
      return { path, mapping, unlisted: mem.projects().length - mapping.projects.length }
    })
    if (typeof found === 'number') return found
    return await importMapping(env, deps, found.path, found.mapping, found.unlisted, 'yes' in args && args.yes)
  } catch (error: unknown) {
    if (error instanceof PromptCancelled) throw error
    const plain = error instanceof Refusal || error instanceof SourceChanged || error instanceof DaemonNotStopped || error instanceof BackupRefusal || error instanceof BackupError
    ;(env.ui?.error ?? env.out)(`kinfold import: ${plain ? error.message : `failed (${errorMessage(error)})`}`)
    return EXIT_FAILED
  }
}

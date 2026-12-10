// `kinfold import claude-mem <db> --plan <mapping.json> | --apply <mapping.json>`:
// copies the claude-mem history into this data folder's store. --plan reads
// claude-mem and writes the mapping the maintainer reviews; --apply writes
// the memory under it, with the daemon stopped, into an emptied store
// (src/resources/import-claude-mem/apply.ts says what it refuses). Local
// tooling on a branch that is never merged: no release carries it.

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { Parsed } from '../../resources/context/types'
import { readDaemonEndpoint } from '../../resources/daemon-info/daemon-info'
import { ImportRefused, applyMapping, importedSessionIds } from '../../resources/import-claude-mem/apply'
import { type Mapping, parseMapping, planMapping } from '../../resources/import-claude-mem/plan'
import { openClaudeMem } from '../../resources/import-claude-mem/read'
import type { InstallEnv, PromptIO } from '../../resources/install-plan/env'
import { DB_FILE } from '../../resources/store/data-dir'
import { openStore } from '../../resources/store/db'
import { DAEMON_GIT_TIMEOUT_MS, gitRunnerWithTimeout } from '../../resources/store/project-key'
import { LAUNCH_AGENT_LABEL } from '../../system/names'
import { osOf } from '../../system/platform/platform'

export interface ImportArgs {
  command: 'plan' | 'apply'
  db: string
  mapping: string
  yes: boolean
}

export type ImportCliEnv = Pick<InstallEnv, 'dataDir' | 'fetch' | 'out' | 'platform' | 'uid'> & {
  now: () => number
  io: Pick<PromptIO, 'interactive' | 'ask'>
  /** Progress lines; stderr by default, so stdout stays the report. */
  progress?: (line: string) => void
}

const IMPORT_USAGE = 'usage: kinfold import claude-mem <db> --plan <mapping.json> | --apply <mapping.json> [--yes]'
const EXIT_OK = 0
const EXIT_FAILED = 1
const HEALTH_TIMEOUT_MS = 2_000

/** Null when argv is not an import command. */
export function parseImportArgs(argv: readonly string[]): Parsed<ImportArgs> | null {
  if (argv[0] !== 'import') return null
  const rest = argv.slice(1)
  if (rest[0] !== 'claude-mem') return { ok: false, error: IMPORT_USAGE }
  const yes = rest.includes('--yes')
  const words = rest.slice(1).filter((word) => word !== '--yes')
  const planAt = words.indexOf('--plan')
  const applyAt = words.indexOf('--apply')
  if ((planAt === -1) === (applyAt === -1)) return { ok: false, error: IMPORT_USAGE }
  const flagAt = planAt === -1 ? applyAt : planAt
  const mapping = words[flagAt + 1]
  const others = words.filter((_, index) => index !== flagAt && index !== flagAt + 1)
  if (mapping === undefined || mapping.startsWith('--') || others.length !== 1 || others[0]!.startsWith('--')) return { ok: false, error: IMPORT_USAGE }
  const db = others[0]!
  for (const path of [db, mapping]) if (!isAbsolute(path)) return { ok: false, error: `kinfold import: ${path} is not an absolute path` }
  return { ok: true, value: { command: planAt === -1 ? 'apply' : 'plan', db, mapping, yes } }
}

const n = (value: number): string => value.toLocaleString('en')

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

function runPlan(env: ImportCliEnv, args: ImportArgs): number {
  if (existsSync(args.mapping)) {
    env.out(`kinfold import: ${args.mapping} already exists; give a new file, so a reviewed mapping is never overwritten`)
    return EXIT_FAILED
  }
  const mem = openClaudeMem(args.db)
  let mapping: Mapping
  try {
    mapping = planMapping(mem, { git: gitRunnerWithTimeout(DAEMON_GIT_TIMEOUT_MS), exists: isDir, listDir, now: env.now(), source: args.db })
  } finally {
    mem.close()
  }
  writeFileSync(args.mapping, `${JSON.stringify(mapping, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
  for (const entry of mapping.projects) env.out(`${entry.name}  ${n(entry.observations)}  ${entry.into.key}  ${entry.reason.split(':')[0]}`)
  const rules = new Map<string, number>()
  for (const entry of mapping.projects) {
    const rule = entry.reason.split(':')[0] ?? ''
    rules.set(rule, (rules.get(rule) ?? 0) + 1)
  }
  env.out(`${n(mapping.projects.length)} projects: ${[...rules].sort().map(([rule, count]) => `${rule} ${n(count)}`).join(', ')}`)
  env.out(`wrote ${args.mapping}; review it (edit into, or set "skip": true), then run --apply with it`)
  return EXIT_OK
}

function stopCommand(env: ImportCliEnv): string {
  return osOf(env.platform) === 'macos' ? `launchctl bootout gui/${env.uid}/${LAUNCH_AGENT_LABEL}` : 'stop the kinfold daemon process'
}

async function daemonAnswers(env: ImportCliEnv): Promise<number | null> {
  const endpoint = readDaemonEndpoint(env.dataDir)
  if (endpoint === null) return null
  try {
    await env.fetch(`http://127.0.0.1:${endpoint.port}/health`, { method: 'GET', signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) })
    return endpoint.port
  } catch {
    return null
  }
}

async function runApply(env: ImportCliEnv, args: ImportArgs): Promise<number> {
  const port = await daemonAnswers(env)
  if (port !== null) {
    env.out(`kinfold import: the daemon is running on port ${port}; stop it first (${stopCommand(env)}) and run this again`)
    return EXIT_FAILED
  }
  if (!existsSync(join(env.dataDir, DB_FILE))) {
    env.out(`kinfold import: no ${DB_FILE} in ${env.dataDir}; import goes into an installed, emptied store`)
    return EXIT_FAILED
  }
  const mem = openClaudeMem(args.db)
  try {
    const parsed = parseMapping(readFileSync(args.mapping, 'utf8'), mem)
    if (!parsed.ok) {
      env.out(`kinfold import: ${parsed.error}`)
      return EXIT_FAILED
    }
    const mapping = parsed.value
    const kept = mapping.projects.filter((entry) => !entry.skip)
    const sum = (field: 'sessions' | 'prompts' | 'observations' | 'summaries'): number => kept.reduce((total, entry) => total + entry[field], 0)
    env.out(`will write ${n(sum('sessions'))} sessions, ${n(sum('prompts'))} prompts, ${n(sum('observations'))} observations and ${n(sum('summaries'))} summaries`)
    env.out(`into ${n(new Set(kept.map((entry) => entry.into.key)).size)} projects in ${env.dataDir} (${n(mapping.projects.length - kept.length)} claude-mem projects skipped)`)
    if (!args.yes) {
      if (!env.io.interactive) {
        env.out('kinfold import: run again with --yes; there is no terminal to ask on')
        return EXIT_FAILED
      }
      const answer = (await env.io.ask('type yes to write it: ')).trim().toLowerCase()
      if (answer !== 'yes') {
        env.out('nothing written')
        return EXIT_FAILED
      }
    }
    const store = openStore(env.dataDir)
    try {
      const earlier = importedSessionIds(store.db)
      if (earlier > 0) env.out(`continuing an earlier run: ${n(earlier)} sessions already written`)
      const progress = env.progress ?? ((line: string): void => {
        process.stderr.write(`${line}\n`)
      })
      const started = env.now()
      const report = applyMapping(store.db, mem, mapping, { now: started, progress: (done, table) => progress(`${table} ${n(done)}`) })
      for (const table of ['sessions', 'prompts', 'observations', 'summaries'] as const) {
        env.out(`${table}: read ${n(report.read[table])}, imported ${n(report.imported[table])}, duplicates ${n(report.duplicates[table])}`)
      }
      for (const row of report.skipped) env.out(`skipped ${row.table}: ${n(row.count)} (${row.reason})`)
      env.out('observations per project:')
      for (const row of report.byProject) env.out(`  ${row.key}  ${n(row.observations)}`)
      env.out(`done in ${((env.now() - started) / 1000).toFixed(1)} s; start the daemon, and its indexer makes the vectors in the background`)
      return EXIT_OK
    } catch (error: unknown) {
      if (error instanceof ImportRefused) {
        env.out(`kinfold import: ${error.message}`)
        return EXIT_FAILED
      }
      throw error
    } finally {
      store.db.close()
    }
  } finally {
    mem.close()
  }
}

export async function runImportCommand(env: ImportCliEnv, args: ImportArgs): Promise<number> {
  return args.command === 'plan' ? runPlan(env, args) : runApply(env, args)
}

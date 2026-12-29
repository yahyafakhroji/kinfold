// One private run from a backup to its scores: open a copy, replay, ask
// before anything is sent, judge, let the person check, report. Each step is
// saved, so running it again goes on where it stopped. The copy is removed on
// every way out, and only the result file (result.ts) stays.

import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readArchive } from '../../../src/resources/backup/archive'
import { stageSnapshot } from '../../../src/resources/backup/restore'
import type { TerminalIO } from '../../../src/resources/install-plan/ports'
import type { ObserverRunner } from '../../../src/resources/observer/types'
import { decodeRecoveryCode } from '../../../src/resources/sqlite/recovery'
import type { Database } from '../../../src/resources/sqlite/types'
import { DATA_DIR_MODE } from '../../../src/resources/store/data-dir'
import { openStore } from '../../../src/resources/store/db'
import type { Meaning } from '../run'
import { type CheckItem, handCheck } from './hand-check'
import { INSTRUCTIONS_ID, type JudgedMemory, type ToJudge, judgeAll, judgePrompt } from './judge'
import { keysOf, replay } from './replay'
import { type SavedRun, oneKeyFor, pickChecks, privateReport, readRun, saveRun, waiting, withFewerChecks } from './result'
import { orderOf, pickPrompts } from './sample'

export interface FlowDeps {
  backup: string
  /** Where the result file goes; the copy lives in it during the run. */
  folder: string
  prompts: number
  /** The judge's model, as the claude command names it. */
  model: string
  runner: ObserverRunner
  /** Null: match on words only (tests). */
  openMeaning: () => Promise<Meaning | null>
  terminal: TerminalIO
  askCode: () => Promise<string>
  confirm: (question: string) => Promise<boolean>
  out: (line: string) => void
}

const PROMPTS_AT_ONCE = 4
const CHARS_PER_TOKEN = 4
const PROGRESS_EVERY = 20

export const copyFolder = (folder: string): string => join(folder, 'copy')

const isChecked = (run: SavedRun): boolean => run.checks.length > 0 && run.checks.every((check) => check.mark !== undefined)

/** The saved run, with the judge's marks dropped when they came from other instructions or another model. */
function savedFor(deps: FlowDeps, path: string, backup: string): SavedRun | null {
  const read = readRun(path)
  if (read === null) return null
  const run = withFewerChecks(read)
  if (run.backup !== backup) throw new Error(`${path} belongs to another backup; move it away or name the backup it was made from`)
  if (run.judge.id === INSTRUCTIONS_ID && run.judge.model === deps.model) return run
  return { ...run, judge: { id: INSTRUCTIONS_ID, model: deps.model }, marks: {} }
}

async function replayAll(deps: FlowDeps, source: string, key: string | null, backup: string): Promise<SavedRun> {
  const seed = orderOf(backup).slice(0, 16)
  const { db } = openStore(dirname(source), { keys: keysOf(key) })
  let picked: ReturnType<typeof pickPrompts>
  try {
    picked = pickPrompts(db, { count: deps.prompts, seed })
    db.query('PRAGMA wal_checkpoint(TRUNCATE)').get()
    // One file again, since that is what the replay copies.
    db.query('PRAGMA journal_mode = DELETE').get()
  } finally {
    db.close()
  }
  if (picked.prompts.length === 0) throw new Error('the backup holds no prompt that can be replayed')
  deps.out(`replaying ${picked.prompts.length} prompts`)
  const meaning = await deps.openMeaning()
  let indexed = 0
  let told = 0
  try {
    const prompts = await replay({
      source, key, workDir: join(copyFolder(deps.folder), 'replay'), picked: picked.prompts, meaning, seed,
      onIndexed: (made) => {
        indexed += made
        if (indexed - told < 1_000) return
        told = indexed
        deps.out(`  prepared ${indexed} memories for the meaning search`)
      },
      onAnswer: (done) => { if (done % PROGRESS_EVERY === 0) deps.out(`  ${done} of ${picked.prompts.length}`) },
    })
    return { format: 1, backup, seed, meaning: meaning?.embedder.model ?? 'off', leftOut: picked.leftOut, prompts, judge: { id: INSTRUCTIONS_ID, model: deps.model }, marks: {}, checks: [] }
  } finally {
    await meaning?.close()
  }
}

function promptText(db: Database, id: number): string {
  return db.query<{ text: string }, { id: number }>('SELECT text FROM prompts WHERE id = $id').get({ id })!.text
}

function memoryOf(db: Database, id: number): JudgedMemory {
  return db.query<JudgedMemory, { id: number }>('SELECT id, title, narrative, host AS agent, occurred_at AS at FROM observations WHERE id = $id').get({ id })!
}

function toJudge(db: Database, run: SavedRun): ToJudge[] {
  return waiting(run).map((prompt) => ({
    id: prompt.id, at: prompt.at, prompt: promptText(db, prompt.id), previous: prompt.previousId === null ? null : promptText(db, prompt.previousId), memories: prompt.pool.map((id) => memoryOf(db, id)),
  }))
}

/** Null when the person said no or the judge could not go on; what was judged is saved either way. */
async function judge(deps: FlowDeps, db: Database, path: string, start: SavedRun): Promise<SavedRun | null> {
  const items = toJudge(db, start)
  if (items.length === 0) return start
  const memories = items.reduce((sum, item) => sum + item.memories.length, 0)
  const chars = items.map(judgePrompt).reduce((sum, { system, user }) => sum + system.length + user.length, 0)
  deps.out(`${items.length} prompts and ${memories} memories are ready to judge, about ${Math.ceil(chars / CHARS_PER_TOKEN / 1_000)} thousand tokens.`)
  deps.out(`They go to Anthropic through your claude command (${deps.model}) and count toward your plan. What the secret rules flag was left out, but those rules can miss one.`)
  if (!await deps.confirm('Send them?')) {
    deps.out('nothing was sent')
    return null
  }
  let run = start
  let done = 0
  const { unjudged, stopped } = await judgeAll(items, {
    runner: deps.runner, atOnce: PROMPTS_AT_ONCE,
    save: (id, marks) => {
      run = { ...run, marks: { ...run.marks, [id]: marks } }
      saveRun(path, run)
      done += 1
      if (done % PROGRESS_EVERY === 0) deps.out(`  judged ${done} of ${items.length}`)
    },
  })
  if (stopped !== null) {
    deps.out(`the judge stopped (${stopped}); what it judged is saved. Run the same command again to go on`)
    return null
  }
  if (unjudged > 0) deps.out(`${unjudged} prompts got no readable answer and are left out`)
  return run
}

async function check(deps: FlowDeps, db: Database, path: string, start: SavedRun): Promise<SavedRun> {
  let run: SavedRun = start.checks.length > 0 ? start : { ...start, checks: pickChecks(start) }
  saveRun(path, run)
  const open = run.checks.filter((entry) => entry.mark === undefined)
  if (open.length === 0) return run
  const prompts = [...new Set(open.map((entry) => entry.prompt))]
  const byPrompt = prompts.map((id) => open.filter((entry) => entry.prompt === id))
  const previousOf = new Map(run.prompts.map((prompt) => [prompt.id, prompt.previousId]))
  const items: CheckItem[] = byPrompt.map((entries, index) => {
    const id = prompts[index]!
    const previous = previousOf.get(id) ?? null
    return { prompt: promptText(db, id), previous: previous === null ? null : promptText(db, previous), memories: entries.map((entry) => memoryOf(db, entry.memory)) }
  })
  deps.out(`Your turn: ${open.length} memories over ${prompts.length} prompts, one key each. q stops at any time and keeps your marks. You are not told what the judge said.`)
  await handCheck(deps.terminal, items, (item, place, mark) => {
    const marked = byPrompt[item]![place]!
    run = { ...run, checks: run.checks.map((entry) => (entry.prompt === marked.prompt && entry.memory === marked.memory ? { ...entry, mark } : entry)) }
    saveRun(path, run)
  }, run.checks.flatMap((entry) => entry.mark ?? []))
  return run
}

function finish(deps: FlowDeps, run: SavedRun): number {
  const { ready, text } = privateReport(run)
  deps.out(`\n${text}`)
  return ready ? 0 : 1
}

/** The exit code: 0 with scores that may be used, 1 when something is left to do. */
export async function runPrivate(deps: FlowDeps): Promise<number> {
  const header = readArchive(deps.backup)
  const backup = header.manifest.snapshot.sha256
  const path = join(deps.folder, 'run.json')
  let saved = savedFor(deps, path, backup)
  if (saved !== null && waiting(saved).length === 0 && isChecked(saved)) {
    const code = finish(deps, saved)
    if (oneKeyFor(saved) === null || !await deps.confirm('Mark them again?')) return code
    saved = { ...saved, checks: [] }
  }

  const key = header.manifest.encrypted ? decodeRecoveryCode(await deps.askCode()) : null
  const copy = copyFolder(deps.folder)
  mkdirSync(deps.folder, { recursive: true, mode: DATA_DIR_MODE })
  rmSync(copy, { recursive: true, force: true })
  try {
    deps.out('opening a copy of the backup; this can take a minute')
    const staged = await stageSnapshot({ dataDir: copy, archivePath: deps.backup, header, key })
    const run = saved ?? await replayAll(deps, staged.path, staged.key, backup)
    saveRun(path, run)
    const { db } = openStore(dirname(staged.path), { keys: keysOf(staged.key) })
    try {
      const judged = await judge(deps, db, path, run)
      return judged === null ? 1 : finish(deps, await check(deps, db, path, judged))
    } finally {
      db.close()
    }
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
}

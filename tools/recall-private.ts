// Measures recall on your own memory, from a backup you name. It never opens
// the store Kinfold uses. Run it yourself, in a terminal:
//   kinfold backup ~/recall.kfb
//   bun tools/recall-private.ts ~/recall.kfb
// It asks for the recovery code, replays 200 of your prompts on a copy, asks
// before it sends them to Claude to be judged, and then has you mark 41
// of the memories yourself, to see whether the judge can be trusted.
// Run it again to go on after a stop. The result, in <backup>-recall/run.json,
// holds ids and marks and no text; the copy is removed on every way out.
//   --model <name>   the judge, as the claude command names it (default sonnet)
//   --prompts <n>    how many prompts to replay (default 200)

import { existsSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { askHidden, createPrompts } from '../src/controllers/install/prompt/prompts'
import { nodeTerminal } from '../src/controllers/install/prompt/terminal'
import { createClaudeCliRunner } from '../src/resources/observer/runners/claude-cli'
import { DB_KEYSTORE_ENV } from '../src/resources/sqlite/keys'
import { SQLITE3MC_LIB_ENV } from '../src/resources/sqlite/library'
import { testLibraryPath } from '../src/resources/tests/sqlite/test-support'
import { copyFolder, runPrivate } from './recall-eval/private/flow'
import { startMeaning } from './recall-eval/run'

const DEFAULT_PROMPTS = 200
const INTERRUPTED = 130

async function main(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { model: { type: 'string', default: 'sonnet' }, prompts: { type: 'string', default: String(DEFAULT_PROMPTS) } } })
  const prompts = Number(values.prompts)
  if (positionals.length !== 1 || !Number.isInteger(prompts) || prompts < 1) throw new Error('usage: bun tools/recall-private.ts <backup file> [--model <name>] [--prompts <n>]')
  const backup = resolve(positionals[0]!)
  if (!existsSync(backup)) throw new Error(`${backup} does not exist; make it with: kinfold backup ${backup}`)
  const terminal = nodeTerminal()
  if (terminal === null) throw new Error('run this in a terminal: it asks for your recovery code and for your marks')

  // The store library is read from the environment only under NODE_ENV=test, and the key store is off, so no Keychain is read.
  process.env.NODE_ENV = 'test'
  process.env[SQLITE3MC_LIB_ENV] = testLibraryPath()
  process.env[DB_KEYSTORE_ENV] = 'none'
  const folder = `${backup}-recall`
  // Ctrl-C between questions ends the process before any finally runs.
  const removeCopy = (): void => rmSync(copyFolder(folder), { recursive: true, force: true })
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => { removeCopy(); process.exit(INTERRUPTED) })

  return runPrivate({
    backup, folder, prompts, model: values.model, terminal,
    runner: createClaudeCliRunner({ dataDir: copyFolder(folder), model: values.model }),
    openMeaning: () => startMeaning(),
    askCode: () => askHidden(terminal, 'Recovery code:'),
    confirm: (question) => createPrompts(terminal).confirm(question, false),
    out: (line) => console.log(line),
  })
}

if (import.meta.main) {
  try {
    process.exit(await main(process.argv.slice(2)))
  } catch (error: unknown) {
    // The message alone: every one thrown on this path is fixed text or a path the person typed.
    console.error(error instanceof Error ? error.message : 'the run failed')
    process.exit(1)
  }
}

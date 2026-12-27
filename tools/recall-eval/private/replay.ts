// Asks the picked prompts again, each against the store as it stood then,
// through the code a daemon answers with. For each it keeps what Kinfold
// gives and a wider pool: the best keyword and meaning matches before any
// cutoff, so a useful memory Kinfold left out shows up too. Works on its own
// copy of the store it is handed, and returns ids and numbers only.
//
// The search index of vectors is dropped from the copy: search then compares
// with every vector instead, which gives the same matches, and a rewind has
// one place less to delete from.

import { chmodSync, constants, copyFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createLateMatches } from '../../../src/resources/context/late-matches'
import { RELATED_VECTOR_K, preparePromptContext } from '../../../src/resources/context/prompt-context'
import { promptTermCandidates } from '../../../src/resources/context/prompt-query'
import { promptForRecall, searchablePrompt } from '../../../src/resources/context/prompt-text'
import { recallKeyword } from '../../../src/resources/context/recall-reads'
import { RELATED_CANDIDATES } from '../../../src/resources/context/related'
import { MAX_CONTEXT_PROMPT_CHARS } from '../../../src/resources/context/types'
import type { DbKeyStore } from '../../../src/resources/sqlite/keys'
import type { Database } from '../../../src/resources/sqlite/types'
import { DATA_DIR_MODE, DATA_FILE_MODE, DB_FILE } from '../../../src/resources/store/data-dir'
import { openStore } from '../../../src/resources/store/db'
import { currentObservationsByIds } from '../../../src/resources/store/related-store'
import { NO_FILTERS } from '../../../src/resources/store/vector-store'
import { dropVecIndex } from '../../../src/resources/vectors/vec-index'
import { DEADLINE_MS, type Meaning, indexAll, searchBy } from '../run'
import { prepareRewind, rewind } from './rewind'
import { type PickedPrompt, holdsSecret, orderOf, shuffled } from './sample'

export interface ReplayedPrompt extends PickedPrompt {
  /** The agent asked, such as claude-code. */
  agent: string
  /** Memories Kinfold gives for the prompt. */
  given: number[]
  /** Those of them that are only new since the session started, not matched to the prompt. */
  fresh: number[]
  /** Everything to judge, given or not, in an order that does not tell which. */
  pool: number[]
  /** Lines given that the secret rules flag: never judged, so left out of every score. */
  secretGiven: number
  tokens: number
}

export interface ReplayInput {
  /** The store to copy; it is only read. */
  source: string
  key: string | null
  /** A folder for the copy; removed at the end. */
  workDir: string
  picked: readonly PickedPrompt[]
  /** Null: match on words only. */
  meaning: Meaning | null
  seed: string
  onAnswer?: (done: number) => void
  onIndexed?: (made: number) => void
}

interface Asked {
  text: string
  host: string
  hostSessionId: string
  cwd: string
  project: string
  sessionId: number
  promptNumber: number
}

const ASKED = `SELECT p.text, s.host, s.host_session_id AS hostSessionId, s.cwd, s.project_key AS project, p.session_id AS sessionId, p.prompt_number AS promptNumber
  FROM prompts p JOIN sessions s ON s.id = p.session_id WHERE p.id = $id`

export const keysOf = (key: string | null): DbKeyStore => ({ name: 'recall-eval', read: () => key, exists: () => key !== null })

type Semantic = ReturnType<typeof searchBy> | null

async function prepareCopy(input: ReplayInput): Promise<void> {
  const { db } = openStore(input.workDir, { keys: keysOf(input.key) })
  try {
    prepareRewind(db)
    if (input.meaning === null) return
    searchBy(db, input.workDir, input.meaning)
    for (const { id } of db.query<{ id: number }, []>('SELECT id FROM vector_spaces').all()) dropVecIndex(db, { id })
    await indexAll(db, input.meaning.embedder, input.onIndexed)
  } finally {
    db.close()
  }
}

/** The closest matches in meaning, leaving out what the session had and its own rows, as the ranking does. */
async function closest(db: Database, semantic: Semantic, asked: Asked, query: string, sent: ReadonlySet<number>): Promise<number[]> {
  if (semantic === null) return []
  const found = await semantic({ query, project: asked.project, k: RELATED_VECTOR_K, deadlineMs: DEADLINE_MS, filters: NO_FILTERS })
  if (found.status !== 'ok') throw new Error(`the meaning search did not answer (${found.status})`)
  const ids = found.hits.map((hit) => hit.id).filter((id) => !sent.has(id))
  const current = new Set(currentObservationsByIds(db, asked.project, ids, asked.sessionId).map((row) => row.id))
  return ids.filter((id) => current.has(id)).slice(0, RELATED_CANDIDATES)
}

function flagged(db: Database, ids: readonly number[]): Set<number> {
  const rows = db.query<{ id: number; text: string }, { ids: string }>(
    "SELECT id, title || char(10) || narrative || char(10) || facts AS text FROM observations WHERE id IN (SELECT value FROM json_each($ids))",
  ).all({ ids: JSON.stringify(ids) })
  return new Set(rows.filter((row) => holdsSecret(row.text)).map((row) => row.id))
}

async function askAgain(db: Database, semantic: Semantic, picked: PickedPrompt, seed: string): Promise<ReplayedPrompt> {
  const asked = db.query<Asked, { id: number }>(ASKED).get({ id: picked.id })!
  rewind(db, { at: picked.at, sessionId: asked.sessionId, promptNumber: asked.promptNumber })
  // What the hook sends for a prompt as typed.
  const prompt = promptForRecall(asked.text).slice(0, MAX_CONTEXT_PROMPT_CHARS)
  const where = { host: asked.host, hostSessionId: asked.hostSessionId }
  const deps = { db, semantic, late: createLateMatches(), log: () => {}, deadlineMs: DEADLINE_MS, now: () => picked.at }
  const answer = await preparePromptContext(deps, { ...where, cwd: asked.cwd, channel: 'prompt', prompt }, asked.project, picked.at)
  if (answer.read !== 'ok' || answer.semantic !== (semantic === null ? 'off' : 'ok')) throw new Error(`a prompt was not answered in full (read ${answer.read}, meaning ${answer.semantic})`)

  const words = recallKeyword(db, { ...where, projectKey: asked.project, now: picked.at, terms: promptTermCandidates(prompt.trim()), limit: RELATED_CANDIDATES })
  const near = await closest(db, semantic, asked, searchablePrompt(prompt.trim()), new Set(words.sentIds))
  const pool = [...new Set([...answer.observationIds, ...words.keywordRows.map((row) => row.id), ...near])]
  const secret = flagged(db, pool)
  const clear = (ids: readonly number[]): number[] => ids.filter((id) => !secret.has(id))
  const given = clear(answer.observationIds)
  const matched = new Set(answer.relatedServed.map((line) => line.observationId))
  return {
    ...picked, agent: asked.host, given, fresh: given.filter((id) => !matched.has(id)), pool: shuffled(clear(pool), (id) => orderOf(seed, picked.id, id)),
    secretGiven: answer.observationIds.length - given.length, tokens: answer.tokens,
  }
}

export async function replay(input: ReplayInput): Promise<ReplayedPrompt[]> {
  mkdirSync(input.workDir, { recursive: true, mode: DATA_DIR_MODE })
  const copy = join(input.workDir, DB_FILE)
  try {
    // A clone where the disk can make one, so a large store costs no second copy.
    copyFileSync(input.source, copy, constants.COPYFILE_FICLONE)
    chmodSync(copy, DATA_FILE_MODE)
    await prepareCopy(input)
    const answers: ReplayedPrompt[] = []
    for (const picked of [...input.picked].sort((a, b) => b.at - a.at || b.id - a.id)) {
      // A connection of its own per prompt: word counts are kept per connection for a minute, and each rewind changes them.
      const { db } = openStore(input.workDir, { keys: keysOf(input.key) })
      try {
        answers.push(await askAgain(db, input.meaning === null ? null : searchBy(db, input.workDir, input.meaning), picked, input.seed))
      } finally {
        db.close()
      }
      input.onAnswer?.(answers.length)
    }
    return answers
  } finally {
    rmSync(input.workDir, { recursive: true, force: true })
  }
}

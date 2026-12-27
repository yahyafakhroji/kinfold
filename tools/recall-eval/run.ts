// Asks every prompt of a set against a throwaway store holding its memories,
// through the code a daemon answers with (preparePromptContext): the same
// terms, search, cutoffs, fusion and token budget. Two things differ from a
// daemon. The deadline is long, so a slow machine cannot change a score, and
// nothing is recorded as sent, so each prompt is asked as if it were the first
// of its session. A meaning search that does not answer ends the run: scoring
// words alone in its place would look like a drop in quality.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createLateMatches } from '../../src/resources/context/late-matches'
import { preparePromptContext } from '../../src/resources/context/prompt-context'
import type { RelatedGate } from '../../src/resources/context/related'
import { openStore } from '../../src/resources/store/db'
import { insertLinks, observationIdByHash, settleContradictions } from '../../src/resources/store/observation-links'
import { insertObservation } from '../../src/resources/store/observer-store'
import { embeddingInputs, upsertVectors } from '../../src/resources/store/vector-store'
import { upsertProject, upsertSession } from '../../src/resources/store/writes'
import type { Database } from '../../src/resources/sqlite/types'
import type { Embedder } from '../../src/resources/vectors/embedder'
import { loadVec0, vec0FileName, vec0Path } from '../../src/resources/vectors/extension'
import { localModelPaths, startLocalEmbedder } from '../../src/resources/vectors/local-embedder'
import { createSemanticSearch } from '../../src/resources/vectors/search'
import type { EvalMemory, EvalSet } from './dataset'
import type { Answer } from './score'

const PROJECT = 'recall-eval'
const WRITER = 'opencode'
const ASKER = 'claude-code'
const ASKING_SESSION = 'asking'
const MINUTE_MS = 60_000
const DAY_MS = 86_400_000
/** Far past any embed: time is reported, never scored. */
export const DEADLINE_MS = 60_000
const EMBED_BATCH = 32

export const VEC0_FILE = join(import.meta.dir, '..', '..', '.cache', 'vec0', vec0FileName(process.platform) ?? 'none')

export interface Meaning {
  embedder: Embedder
  /** The pinned sqlite-vec library (bun tools/fetch-vec0.ts). */
  vec0: string
  close: () => Promise<void>
}

export interface RunOptions {
  /** An empty folder for the throwaway store. */
  dataDir: string
  /** Null: match on words only. */
  meaning: Meaning | null
  gate?: RelatedGate
}

export interface EvalRun {
  answers: Answer[]
  /** Time per prompt, in the set's order. */
  ms: number[]
}

/** The model Kinfold ships (bun tools/fetch-model.ts). */
export async function startMeaning(vec0: string = VEC0_FILE): Promise<Meaning> {
  const paths = localModelPaths()
  if (!paths.ok) throw new Error(paths.reason)
  const started = await startLocalEmbedder({ paths: paths.paths })
  if (!started.ok) throw new Error(started.reason)
  return { embedder: started.embedder, vec0, close: () => started.embedder.close() }
}

/** Memories in the order they were made, a minute apart within a day; returns each store id's ref. */
function seed(db: Database, memories: readonly EvalMemory[]): Map<number, string> {
  const first = Math.min(...memories.map((memory) => Date.parse(memory.at)))
  upsertProject(db, { key: PROJECT, kind: 'path', displayName: PROJECT }, first)
  const sessionId = upsertSession(db, { host: WRITER, hostSessionId: 'writing', projectKey: PROJECT, cwd: `/${PROJECT}`, occurredAt: first })
  const idOf = new Map<string, number>()
  memories.forEach((memory, index) => {
    const at = Date.parse(memory.at) + index * MINUTE_MS
    insertObservation(db, {
      projectKey: PROJECT, sessionId, host: WRITER, promptNumber: 1, type: 'discovery', title: memory.title, narrative: memory.narrative, facts: '[]', files: '[]',
      evidence: 'tool-verified', sourceEventIds: '[]', observerModel: 'recall-eval', contentHash: memory.ref, occurredAt: at, createdAt: at,
    })
    const id = observationIdByHash(db, PROJECT, memory.ref)
    if (id === null) throw new Error(`memory ${memory.ref} was not stored`)
    idOf.set(memory.ref, id)
  })
  for (const memory of memories) {
    if (memory.replaces === undefined) continue
    const old = idOf.get(memory.replaces)!
    insertLinks(db, idOf.get(memory.ref)!, [{ kind: 'updates', observationId: old }], first)
    if (settleContradictions(db, [old]) !== 1) throw new Error(`${memory.ref} did not replace ${memory.replaces}`)
  }
  return new Map([...idOf].map(([ref, id]) => [id, ref]))
}

/** Makes the vectors a store has none of; `onBatch` hears how many each batch made. */
export async function indexAll(db: Database, embedder: Embedder, onBatch: (made: number) => void = () => {}): Promise<void> {
  const space = { model: embedder.model, dims: embedder.dims }
  for (let inputs = embeddingInputs(db, space, EMBED_BATCH); inputs.length > 0; inputs = embeddingInputs(db, space, EMBED_BATCH)) {
    const vectors = await embedder.embed(inputs.map((input) => input.text))
    if (upsertVectors(db, embedder.model, inputs.map((input, index) => ({ ...input, vector: vectors[index]! })), 0) === 0) throw new Error('no vector was stored')
    onBatch(inputs.length)
  }
}

/** Meaning search over the vectors the store holds; `dataDir` gets its own copy of sqlite-vec, checked before it loads. */
export function searchBy(db: Database, dataDir: string, meaning: Meaning): ReturnType<typeof createSemanticSearch> {
  if (!existsSync(vec0Path(dataDir))) {
    mkdirSync(dirname(vec0Path(dataDir)), { recursive: true })
    copyFileSync(meaning.vec0, vec0Path(dataDir))
  }
  const support = loadVec0(db, dataDir)
  if (!support.ok) throw new Error(support.reason)
  return createSemanticSearch({ db, embedder: meaning.embedder, support })
}

export async function runEval(set: EvalSet, options: RunOptions): Promise<EvalRun> {
  mkdirSync(options.dataDir, { recursive: true })
  const { db } = openStore(options.dataDir)
  try {
    const refOf = seed(db, set.memories)
    const semantic = options.meaning === null ? null : searchBy(db, options.dataDir, options.meaning)
    if (options.meaning !== null) await indexAll(db, options.meaning.embedder)
    const expected = semantic === null ? 'off' : 'ok'
    // The asking session starts after every memory was made, so nothing is new to it and only the match decides.
    const now = Math.max(...set.memories.map((memory) => Date.parse(memory.at))) + 2 * DAY_MS
    upsertSession(db, { host: ASKER, hostSessionId: ASKING_SESSION, projectKey: PROJECT, cwd: `/${PROJECT}`, occurredAt: now })
    const deps = { db, semantic, log: () => {}, deadlineMs: DEADLINE_MS, now: () => now, ...(options.gate === undefined ? {} : { gate: options.gate }) }

    const answers: Answer[] = []
    const ms: number[] = []
    for (const prompt of set.prompts) {
      const startedAt = performance.now()
      const answer = await preparePromptContext({ ...deps, late: createLateMatches() }, { host: ASKER, hostSessionId: ASKING_SESSION, cwd: `/${PROJECT}`, channel: 'prompt', prompt: prompt.prompt }, PROJECT, now)
      ms.push(performance.now() - startedAt)
      if (answer.read !== 'ok' || answer.semantic !== expected) throw new Error(`${prompt.id} was not answered in full (read ${answer.read}, meaning ${answer.semantic})`)
      answers.push({ id: prompt.id, kind: prompt.kind, useful: prompt.useful, given: answer.observationIds.map((id) => refOf.get(id)!), tokens: answer.tokens })
    }
    return { answers, ms }
  } finally {
    db.close()
  }
}

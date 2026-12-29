// The public test set: memories written from Kinfold's own merged pull
// requests (the title by hand, the text word for word from the request) and
// prompts labelled with the memories that would help. One JSON object per
// line, so a changed label is one changed line in review. Labels say what
// would help whoever reads the answer, whatever the ranking returns.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isRecord } from '../../src/system/contract/event'

export interface EvalMemory {
  /** The pull request and the bullet in it, such as 28.0. */
  ref: string
  /** The day it merged. */
  at: string
  title: string
  narrative: string
  /** The memory this one updates; that one is hidden, as in a real store. */
  replaces?: string
}

export interface EvalPrompt {
  id: string
  kind: string
  prompt: string
  /** Refs of the memories that would help; empty when none would. */
  useful: readonly string[]
  /** Scored apart and never shown, so nothing is tuned on it. */
  aside?: true
}

export interface EvalSet {
  memories: readonly EvalMemory[]
  prompts: readonly EvalPrompt[]
}

const DAY = /^\d{4}-\d{2}-\d{2}$/
const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''

function isMemory(value: unknown): value is EvalMemory {
  return isRecord(value) && isText(value.ref) && isText(value.at) && DAY.test(value.at) && isText(value.title) && isText(value.narrative) && (value.replaces === undefined || isText(value.replaces))
}

function isPrompt(value: unknown): value is EvalPrompt {
  return isRecord(value) && isText(value.id) && isText(value.kind) && isText(value.prompt) && Array.isArray(value.useful) && value.useful.every(isText) && (value.aside === undefined || value.aside === true)
}

function parseLines<T>(name: string, text: string, accepts: (value: unknown) => value is T): T[] {
  return text.split(/\r?\n/).flatMap((line, index) => {
    if (line.trim() === '') return []
    const value: unknown = JSON.parse(line)
    if (!accepts(value)) throw new Error(`${name} line ${index + 1} is missing a field or has one of the wrong type`)
    return [value]
  })
}

function refuseRepeats(names: readonly string[]): void {
  const seen = new Set<string>()
  for (const name of names) {
    if (seen.has(name)) throw new Error(`${name} is there twice`)
    seen.add(name)
  }
}

export function parseSet(memoriesText: string, promptsText: string): EvalSet {
  const memories = parseLines('memories', memoriesText, isMemory)
  const prompts = parseLines('prompts', promptsText, isPrompt)
  refuseRepeats(memories.map((memory) => memory.ref))
  refuseRepeats(prompts.map((prompt) => prompt.id))
  const byRef = new Map(memories.map((memory) => [memory.ref, memory]))
  const replaced = new Set<string>()
  for (const memory of memories) {
    if (memory.replaces === undefined) continue
    const old = byRef.get(memory.replaces)
    if (old === undefined) throw new Error(`${memory.ref} replaces ${memory.replaces}, which is not there`)
    if (old.at > memory.at) throw new Error(`${memory.ref} is older than ${memory.replaces}, which it replaces`)
    replaced.add(memory.replaces)
  }
  for (const prompt of prompts) {
    refuseRepeats(prompt.useful)
    for (const ref of prompt.useful) {
      if (!byRef.has(ref)) throw new Error(`${prompt.id} names ${ref}, which is not a memory`)
      if (replaced.has(ref)) throw new Error(`${prompt.id} names ${ref}, which a later memory replaced`)
    }
  }
  return { memories, prompts }
}

export function splitPrompts(prompts: readonly EvalPrompt[]): { tuning: EvalPrompt[]; aside: EvalPrompt[] } {
  return { tuning: prompts.filter((prompt) => prompt.aside !== true), aside: prompts.filter((prompt) => prompt.aside === true) }
}

export function loadPublicSet(dir: string = import.meta.dir): EvalSet {
  return parseSet(readFileSync(join(dir, 'memories.jsonl'), 'utf8'), readFileSync(join(dir, 'prompts.jsonl'), 'utf8'))
}

/** Of the parsed set, so line endings do not matter. */
export function setId(set: EvalSet): string {
  return createHash('sha256').update(JSON.stringify([set.memories, set.prompts])).digest('hex').slice(0, 16)
}

// The /data/memories routes: add a memory, correct one, undo a correction
// (src/resources/data-control/user-memory.ts), pin and unpin (pins.ts).
// `kinfold remember|correct|pin|unpin` and the dashboard call them. They sit under /data/, so a central device refuses
// them with "run this on the hub". Logs carry ids and counts, never the text
// or a project.

import { isAbsolute } from 'node:path'
import type { Parsed } from '../../resources/context/types'
import { type CorrectOutcome, type Remembered, type UndoOutcome, type UserMemoryDeps, correctMemory, parseMemoryText, rememberText, undoCorrection } from '../../resources/data-control/user-memory'
import { type PinOutcome, type UnpinOutcome, pinMemory, unpinMemory } from '../../resources/data-control/pins'
import type { MarkerKey } from '../../resources/redaction/redact'
import type { Database } from '../../resources/sqlite/types'
import { projectDisplayName } from '../../resources/store/context-store'
import type { ProjectKeyResolver } from '../../resources/store/project-key'
import { canonicalKey } from '../../resources/store/project-merge'
import { upsertProject } from '../../resources/store/writes'
import type { Exclusive } from '../../resources/vectors/vector-worker'
import { isRecord } from '../../system/contract/event'
import type { RouteAnswer } from './data-routes'

export const MEMORIES_PATH = '/data/memories'
const ONE_PATH = /^\/data\/memories\/(\d{1,15})\/(correct|undo|pin|unpin)$/
const MAX_CWD_CHARS = 4_096
const MAX_KEY_CHARS = 4_200

export interface RememberRequest {
  text: string
  /** The folder whose project it belongs to, or a project's key. */
  place: { cwd: string } | { project: string }
}

export type RememberAnswer = Remembered & { projectKey: string; projectName: string }

type Named<T> = Extract<T, { ok: false }> | (Extract<T, { ok: true }> & { projectName: string })
export type PinAnswer = Omit<Extract<Named<PinOutcome>, { ok: true }>, 'ok'>
export type UnpinAnswer = Omit<Extract<Named<UnpinOutcome>, { ok: true }>, 'ok'>

export interface UserMemoryHandlers {
  /** Null when `project` names none. */
  remember: (request: RememberRequest) => RememberAnswer | null
  correct: (id: number, text: string) => CorrectOutcome
  undo: (id: number) => UndoOutcome
  pin: (id: number) => Named<PinOutcome>
  unpin: (id: number) => Named<UnpinOutcome>
}

export interface UserMemoryRouteDeps {
  db: Database
  projectKeyFor: ProjectKeyResolver
  markerKey: () => MarkerKey
  now: () => number
  log: (line: string) => void
  /** Memory changed: the daemon drops the dashboard's kept reports. */
  onChanged: () => void
}

export function userMemoryHandlers(deps: UserMemoryRouteDeps): UserMemoryHandlers {
  const { db, log } = deps
  const writing = (): UserMemoryDeps => ({ ...deps.markerKey(), now: deps.now })
  const projectOf = (place: RememberRequest['place']): string | null => {
    if ('project' in place) return projectDisplayName(db, place.project) === null ? null : canonicalKey(db, place.project)
    const project = deps.projectKeyFor(place.cwd)
    upsertProject(db, project, deps.now())
    return canonicalKey(db, project.key)
  }
  const nameOf = (key: string): string => projectDisplayName(db, key) ?? key
  return {
    remember: ({ text, place }) => {
      const projectKey = projectOf(place)
      if (projectKey === null) return null
      const saved = rememberText(db, projectKey, text, writing())
      if (!saved.already) deps.onChanged()
      log(`memory remembered id=${saved.id} already=${saved.already} hidden=${saved.hidden}`)
      return { ...saved, projectKey, projectName: nameOf(projectKey) }
    },
    correct: (id, text) => {
      const outcome = correctMemory(db, id, text, writing())
      if (outcome.ok) deps.onChanged()
      log(`memory corrected id=${id} ${outcome.ok ? `by=${outcome.id} hidden=${outcome.hidden}` : `refused=${outcome.status}`}`)
      return outcome
    },
    undo: (id) => {
      const outcome = undoCorrection(db, id, deps)
      if (outcome.ok) deps.onChanged()
      log(`memory correction undone id=${id} ${outcome.ok ? `removed=${outcome.removed}` : `refused=${outcome.status}`}`)
      return outcome
    },
    pin: (id) => {
      const outcome = pinMemory(db, id, deps.now())
      if (outcome.ok && outcome.changed) deps.onChanged()
      log(`memory pinned id=${id} ${outcome.ok ? `changed=${outcome.changed} pins=${outcome.pinned}` : `refused=${outcome.status}`}`)
      return outcome.ok ? { ...outcome, projectName: nameOf(outcome.projectKey) } : outcome
    },
    unpin: (id) => {
      const outcome = unpinMemory(db, id, deps.now())
      if (outcome.ok && outcome.changed) deps.onChanged()
      log(`memory unpinned id=${id} ${outcome.ok ? `changed=${outcome.changed} pins=${outcome.pinned}` : `refused=${outcome.status}`}`)
      return outcome.ok ? { ...outcome, projectName: nameOf(outcome.projectKey) } : outcome
    },
  }
}

const onlyKeys = (body: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(body).every((key) => keys.includes(key))

export function parseRemember(body: unknown): Parsed<RememberRequest> {
  const usage = 'body must be {"text": string} with either "cwd", an absolute path, or "project", a project key'
  if (!isRecord(body) || !onlyKeys(body, ['text', 'cwd', 'project']) || (body.cwd === undefined) === (body.project === undefined)) return { ok: false, error: usage }
  const text = parseMemoryText(body.text)
  if (!text.ok) return text
  const { cwd, project } = body
  if (cwd !== undefined) return typeof cwd === 'string' && isAbsolute(cwd) && cwd.length <= MAX_CWD_CHARS ? { ok: true, value: { text: text.value, place: { cwd } } } : { ok: false, error: usage }
  return typeof project === 'string' && project !== '' && project.length <= MAX_KEY_CHARS ? { ok: true, value: { text: text.value, place: { project } } } : { ok: false, error: usage }
}

function parseCorrection(body: unknown): Parsed<string> {
  return isRecord(body) && onlyKeys(body, ['text']) ? parseMemoryText(body.text) : { ok: false, error: 'body must be {"text": string}' }
}

function outcomeAnswer(outcome: CorrectOutcome | UndoOutcome | ReturnType<UserMemoryHandlers['pin' | 'unpin']>): RouteAnswer {
  if (!outcome.ok) return { status: outcome.status, body: { error: outcome.error } }
  const { ok: _ok, ...body } = outcome
  return { status: 200, body }
}

/** Null when the path is not one of these. */
export async function userMemoryRoute(method: string, path: string, readBody: () => Promise<Parsed<unknown>>, handlers: UserMemoryHandlers, exclusive: Exclusive): Promise<RouteAnswer | null> {
  const one = ONE_PATH.exec(path)
  if (path !== MEMORIES_PATH && one === null) return null
  if (method !== 'POST') return { status: 405, body: { error: 'method not allowed' } }
  if (one?.[2] === 'undo') return outcomeAnswer(await exclusive(() => handlers.undo(Number(one[1]))))
  if (one?.[2] === 'pin' || one?.[2] === 'unpin') return outcomeAnswer(handlers[one[2]](Number(one[1])))
  const raw = await readBody()
  if (!raw.ok) return { status: 400, body: { error: raw.error } }
  if (one !== null) {
    const text = parseCorrection(raw.value)
    return text.ok ? outcomeAnswer(handlers.correct(Number(one[1]), text.value)) : { status: 400, body: { error: text.error } }
  }
  const request = parseRemember(raw.value)
  if (!request.ok) return { status: 400, body: { error: request.error } }
  const saved = handlers.remember(request.value)
  return saved === null ? { status: 404, body: { error: 'no such project; kinfold project list shows the keys' } } : { status: 200, body: saved }
}

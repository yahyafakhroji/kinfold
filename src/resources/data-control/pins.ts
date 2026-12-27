// Pins: memories the user wants every session to start with. A pinned memory
// leads the session-start pack whatever its age (context/packs.ts), retention
// leaves it alone (store/retention-store.ts), and no agent can replace it
// (store/observation-links.ts). Pins cost tokens in every session, so a
// project holds MAX_PINS. A corrected memory keeps its own mark while its
// correction carries the pin, so undo gives the pin back; only memories that
// agents are given count towards the limit.

import { plainName } from '../central/mode'
import { oneLine } from '../context/pack'
import { rebuildProjectPacks } from '../context/packs'
import type { Database } from '../sqlite/types'
import { settleContradictions } from '../store/observation-links'

export const MAX_PINS = 10
const LISTED_TITLE_CHARS = 60

type Refused = { ok: false; status: 404 | 409; error: string }
interface Counted {
  ok: true
  id: number
  /** False when it was that way already. */
  changed: boolean
  /** Pins the project has now. */
  pinned: number
  limit: number
  projectKey: string
}
export type PinOutcome = Counted | Refused
/** replacedBy: an agent's newer memory that the pin had held off, and that applies now. */
export type UnpinOutcome = (Counted & { replacedBy: number | null }) | Refused

interface Target {
  projectKey: string
  pinnedAt: number | null
  hiddenBy: number | null
}

const targetOf = (db: Database, id: number): Target | null =>
  db.query<Target, { id: number }>('SELECT project_key AS projectKey, pinned_at AS pinnedAt, contradicted_by AS hiddenBy FROM observations WHERE id = $id').get({ id })
const missing = (id: number): Refused => ({ ok: false, status: 404, error: `no memory #${id}` })

function pinsOf(db: Database, projectKey: string): { id: number; title: string }[] {
  return db.query<{ id: number; title: string }, { projectKey: string }>(
    'SELECT id, title FROM observations WHERE project_key = $projectKey AND pinned_at IS NOT NULL AND contradicted_by IS NULL ORDER BY pinned_at, id',
  ).all({ projectKey })
}

const counted = (db: Database, id: number, projectKey: string, changed: boolean): Counted =>
  ({ ok: true, id, changed, pinned: pinsOf(db, projectKey).length, limit: MAX_PINS, projectKey })

export function pinMemory(db: Database, id: number, now: number): PinOutcome {
  return db.transaction((): PinOutcome => {
    const target = targetOf(db, id)
    if (target === null) return missing(id)
    const { projectKey, hiddenBy } = target
    if (hiddenBy !== null) return { ok: false, status: 409, error: `#${id} is replaced by #${hiddenBy}; pin #${hiddenBy} instead` }
    if (target.pinnedAt !== null) return counted(db, id, projectKey, false)
    const pins = pinsOf(db, projectKey)
    if (pins.length >= MAX_PINS) {
      const listed = pins.map((pin) => `  #${pin.id} ${plainName(oneLine(pin.title, LISTED_TITLE_CHARS))}`)
      return { ok: false, status: 409, error: [`this project already has ${pins.length} pinned memories, and ${MAX_PINS} is the most; unpin one first:`, ...listed].join('\n') }
    }
    db.query('UPDATE observations SET pinned_at = $now WHERE id = $id').run({ id, now })
    rebuildProjectPacks(db, projectKey, now)
    return counted(db, id, projectKey, true)
  })()
}

/** The memories it corrected lose their mark too, or undoing the correction would bring a pin back that the user took away. */
const UNPIN = `WITH RECURSIVE chain(id) AS (VALUES ($id) UNION SELECT o.id FROM observations o JOIN chain ON o.contradicted_by = chain.id)
  UPDATE observations SET pinned_at = NULL WHERE id IN (SELECT id FROM chain) AND pinned_at IS NOT NULL`

export function unpinMemory(db: Database, id: number, now: number): UnpinOutcome {
  return db.transaction((): UnpinOutcome => {
    const target = targetOf(db, id)
    if (target === null) return missing(id)
    const { projectKey } = target
    if (target.pinnedAt === null || target.hiddenBy !== null) return { ...counted(db, id, projectKey, false), replacedBy: null }
    db.query(UNPIN).run({ id })
    settleContradictions(db, [id])
    rebuildProjectPacks(db, projectKey, now)
    return { ...counted(db, id, projectKey, true), replacedBy: targetOf(db, id)?.hiddenBy ?? null }
  })()
}

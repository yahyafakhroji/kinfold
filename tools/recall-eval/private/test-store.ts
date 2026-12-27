// A small made-up store for the private test's own tests: one project, one
// session, started at minute 3, asking and one that wrote the memories.

import { mkdirSync } from 'node:fs'
import { type Store, openStore } from '../../../src/resources/store/db'
import { recordInjection } from '../../../src/resources/store/context-store'
import { insertLinks, observationIdByHash, settleContradictions } from '../../../src/resources/store/observation-links'
import { insertObservation } from '../../../src/resources/store/observer-store'
import { insertPrompt, upsertProject, upsertSession } from '../../../src/resources/store/writes'
import { keysOf } from './replay'

export const PROJECT = 'github.com/acme/private-project-name'
export const START = Date.parse('2026-11-01T00:00:00Z')
/** Minutes after START. */
export const at = (minutes: number): number => START + minutes * 60_000

export interface TestStore extends Store {
  dataDir: string
  asking: number
  writing: number
  remember: (title: string, minutes: number, extra?: { narrative?: string; sessionId?: number }) => number
  replace: (newer: number, older: number, minutes: number) => void
  ask: (text: string, minutes: number, number: number, sessionId?: number) => number
  give: (ids: number[], minutes: number, channel?: 'session_start' | 'prompt') => void
}

export function testStore(dataDir: string, key: string | null = null): TestStore {
  mkdirSync(dataDir, { recursive: true })
  const store = openStore(dataDir, key === null ? {} : { keys: keysOf(key) })
  const { db } = store
  upsertProject(db, { key: PROJECT, kind: 'path', displayName: 'private-project-name' }, START)
  const session = (host: string, id: string, started: number): number => upsertSession(db, { host, hostSessionId: id, projectKey: PROJECT, cwd: '/secret-place', occurredAt: started })
  const writing = session('opencode', 'writing', START)
  const asking = session('claude-code', 'asking', at(3))
  let made = 0
  return {
    ...store, dataDir, asking, writing,
    remember: (title, minutes, extra = {}) => {
      made += 1
      const contentHash = `made-${made}`
      insertObservation(db, {
        projectKey: PROJECT, sessionId: extra.sessionId ?? writing, host: 'opencode', promptNumber: 1, type: 'discovery', title, narrative: extra.narrative ?? title, facts: '[]', files: '[]',
        evidence: 'tool-verified', sourceEventIds: '[]', observerModel: 'test', contentHash, occurredAt: at(minutes), createdAt: at(minutes),
      })
      return observationIdByHash(db, PROJECT, contentHash)!
    },
    replace: (newer, older, minutes) => {
      insertLinks(db, newer, [{ kind: 'updates', observationId: older }], at(minutes))
      settleContradictions(db, [older])
    },
    ask: (text, minutes, promptNumber, sessionId = asking) => {
      insertPrompt(db, { sessionId, promptNumber, text, occurredAt: at(minutes) })
      return db.query<{ id: number }, []>('SELECT max(id) AS id FROM prompts').get()!.id
    },
    give: (ids, minutes, channel = 'prompt') => {
      recordInjection(db, { sessionId: asking, host: 'claude-code', hostSessionId: 'asking', projectKey: PROJECT, observationIds: ids, channel, tokens: 10, occurredAt: at(minutes) } as Parameters<typeof recordInjection>[1])
    },
  }
}

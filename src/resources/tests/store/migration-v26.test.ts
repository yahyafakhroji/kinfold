import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTestDatabase, runMigrations } from '../sqlite/test-support'
import { openStore } from '../../store/db'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kinfold-migrate-v26-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

test('migration 25 -> 26 keeps every memory and pins none', () => {
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const old = openTestDatabase(join(dataDir, 'memory.db'))
  runMigrations(old, 25)
  old.run('PRAGMA user_version = 25')
  old.run("INSERT INTO projects (key, key_kind, display_name, created_at) VALUES ('p', 'path', 'p', 1)")
  old.run(`INSERT INTO observations (project_key, host, type, title, evidence, content_hash, occurred_at, created_at)
    VALUES ('p', 'codex', 'decision', 'Kept', 'tool-verified', 'h', 1, 1)`)
  old.close()

  const store = openStore(dataDir)
  try {
    expect(store.db.query('SELECT title, pinned_at AS pinnedAt FROM observations').all()).toEqual([{ title: 'Kept', pinnedAt: null }])
  } finally {
    store.db.close()
  }
})

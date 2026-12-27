import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTestDatabase, runMigrations } from '../sqlite/test-support'
import { openStore } from '../../store/db'
import { MIGRATIONS } from '../../store/schema'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kinfold-migrate-v24-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

test('migration 23 -> 24 adds an empty table of code marks and keeps the memory', () => {
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const old = openTestDatabase(join(dataDir, 'memory.db'))
  runMigrations(old, 23)
  old.run('PRAGMA user_version = 23')
  old.run("INSERT INTO projects (key, key_kind, display_name, created_at) VALUES ('org/repo', 'git-remote', 'repo', 1)")
  old.close()

  const store = openStore(dataDir)
  try {
    expect(store.db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version).toBe(MIGRATIONS.length)
    expect(store.db.query('SELECT key FROM projects').all()).toEqual([{ key: 'org/repo' }])
    expect(store.db.query('SELECT * FROM observation_code_state').all()).toEqual([])
  } finally {
    store.db.close()
  }
})

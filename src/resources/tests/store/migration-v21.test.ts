import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTestDatabase } from '../sqlite/test-support'
import { openStore } from '../../store/db'
import { MIGRATIONS } from '../../store/schema'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kinfold-migrate-v21-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

test('migration 20 -> 21 gives every observer_settings row schedule default and keeps enabled', () => {
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const old = openTestDatabase(join(dataDir, 'memory.db'))
  for (const sql of MIGRATIONS.slice(0, 20)) old.run(sql)
  old.run('PRAGMA user_version = 20')
  old.run("INSERT INTO observer_settings (host, provider, model, credential_ref, enabled, updated_at) VALUES ('claude-code', 'claude-cli', 'haiku', NULL, 1, 5)")
  old.run("INSERT INTO observer_settings (host, provider, model, credential_ref, enabled, updated_at) VALUES ('codex', 'openrouter', 'openrouter/auto', 'openrouter', 0, 6)")
  old.close()

  const store = openStore(dataDir)
  try {
    expect(store.db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version).toBe(MIGRATIONS.length)
    expect(store.db.query('SELECT host, enabled, schedule FROM observer_settings ORDER BY host').all()).toEqual([
      { host: 'claude-code', enabled: 1, schedule: 'default' },
      { host: 'codex', enabled: 0, schedule: 'default' },
    ])
  } finally {
    store.db.close()
  }
})

test('schema 21 refuses a schedule other than default or save', () => {
  const store = openStore(join(root, 'data'))
  try {
    store.db.run("INSERT INTO observer_settings (host, provider, model, credential_ref, enabled, updated_at) VALUES ('codex', 'openrouter', 'm', NULL, 1, 1)")
    expect(() => store.db.run("UPDATE observer_settings SET schedule = 'weekly'")).toThrow()
    store.db.run("UPDATE observer_settings SET schedule = 'save'")
    expect(store.db.query('SELECT schedule FROM observer_settings').all()).toEqual([{ schedule: 'save' }])
  } finally {
    store.db.close()
  }
})

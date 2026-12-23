import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTestDatabase } from '../sqlite/test-support'
import { openStore } from '../../store/db'
import { MIGRATIONS } from '../../store/schema'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kinfold-migrate-v22-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

test('migration 21 -> 22 adds no fallback to any row or run and keeps enabled and schedule', () => {
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const old = openTestDatabase(join(dataDir, 'memory.db'))
  for (const sql of MIGRATIONS.slice(0, 21)) old.run(sql)
  old.run('PRAGMA user_version = 21')
  old.run("INSERT INTO observer_settings (host, provider, model, credential_ref, enabled, schedule, updated_at) VALUES ('claude-code', 'claude-cli', 'haiku', NULL, 1, 'save', 5)")
  old.run("INSERT INTO observer_settings (host, provider, model, credential_ref, enabled, updated_at) VALUES ('codex', 'openrouter', 'openrouter/auto', 'openrouter', 0, 6)")
  old.run("INSERT INTO projects (key, key_kind, display_name, created_at) VALUES ('org/repo', 'git-remote', 'repo', 1)")
  old.run("INSERT INTO sessions (id, host, host_session_id, project_key, cwd, started_at, last_event_at) VALUES (1, 'claude-code', 's1', 'org/repo', '/work/repo', 1, 1)")
  old.run("INSERT INTO observer_runs (session_id, host, provider, model, status, event_count, started_at) VALUES (1, 'claude-code', 'claude-cli', 'haiku', 'succeeded', 1, 1)")
  old.close()

  const store = openStore(dataDir)
  try {
    expect(store.db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version).toBe(MIGRATIONS.length)
    const none = { fallback_provider: null, fallback_model: null, fallback_credential_ref: null, fallback_endpoint: null }
    expect(store.db.query('SELECT host, enabled, schedule, fallback_provider, fallback_model, fallback_credential_ref, fallback_endpoint FROM observer_settings ORDER BY host').all()).toEqual([
      { host: 'claude-code', enabled: 1, schedule: 'save', ...none },
      { host: 'codex', enabled: 0, schedule: 'default', ...none },
    ])
    expect(store.db.query('SELECT provider, fallback_for FROM observer_runs').all()).toEqual([{ provider: 'claude-cli', fallback_for: null }])
  } finally {
    store.db.close()
  }
})

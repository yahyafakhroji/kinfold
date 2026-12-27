import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTestDatabase, runMigrations } from '../sqlite/test-support'
import { openStore } from '../../store/db'
import { turnUsageRows } from '../../store/impact-reads'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kinfold-migrate-v25-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

test('migration 24 -> 25 keeps the turns already measured and leaves unknown whether there was memory for them', () => {
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const old = openTestDatabase(join(dataDir, 'memory.db'))
  runMigrations(old, 24)
  old.run('PRAGMA user_version = 24')
  old.run("INSERT INTO projects (key, key_kind, display_name, created_at) VALUES ('p', 'path', 'p', 1)")
  old.run("INSERT INTO sessions (id, host, host_session_id, project_key, cwd, started_at, last_event_at) VALUES (1, 'claude-code', 's', 'p', '/p', 1, 1)")
  old.run(`INSERT INTO turn_usage (session_id, prompt_number, host, project_key, held_out, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, tool_calls, duration_ms, occurred_at)
    VALUES (1, 1, 'claude-code', 'p', 1, 1, 2, 3, 4, 5, 6, 7)`)
  old.close()

  const store = openStore(dataDir)
  try {
    expect(turnUsageRows(store.db)).toEqual([{ host: 'claude-code', heldOut: true, memoryReady: null, projectKey: 'p', tokens: 10, outputTokens: 2, toolCalls: 5, durationMs: 6 }])
    expect(store.db.query("SELECT count(*) AS n FROM pragma_table_info('injections') WHERE name = 'memory_ready'").get()).toEqual({ n: 1 })
  } finally {
    store.db.close()
  }
})

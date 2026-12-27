// The daemon runs the code check on its timer: a memory whose file a commit
// deleted gets its mark without anyone asking, and a stop ends the timer.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveProjectKey } from '../../../resources/store/project-key'
import { openStore } from '../../../resources/store/db'
import { upsertProject, upsertSession } from '../../../resources/store/writes'
import { seedObservation } from '../../../resources/tests/context/test-support'
import { type RunningDaemon, startDaemon } from '../../daemon/daemon'

let root: string
let daemon: RunningDaemon | null = null
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'kinfold-codecheck-')))
})
afterEach(async () => {
  await daemon?.stop()
  daemon = null
  rmSync(root, { recursive: true, force: true })
})

test('a deleted file marks its memory on the next tick', async () => {
  const repo = join(root, 'repo')
  const dataDir = join(root, 'data')
  mkdirSync(repo)
  const git = (...args: string[]): void => {
    if (!Bun.spawnSync(['git', '-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]).success) throw new Error(`git ${args[0]}`)
  }
  git('init', '-q')
  writeFileSync(join(repo, 'old.ts'), 'export const a = 1\n')
  writeFileSync(join(repo, 'new.ts'), 'something else entirely\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'one')
  rmSync(join(repo, 'old.ts'))
  git('add', '-A')
  git('commit', '-q', '-m', 'two')

  const store = openStore(dataDir)
  const project = resolveProjectKey(repo)
  const at = Date.now() - 60_000
  upsertProject(store.db, project, at)
  const session = upsertSession(store.db, { host: 'codex', hostSessionId: 's', projectKey: project.key, cwd: repo, occurredAt: at })
  const id = seedObservation(store, { sessionId: session, projectKey: project.key, host: 'codex', title: 'Old holds one', at })
  store.db.query('UPDATE observations SET files = ? WHERE id = ?').run('["old.ts"]', id)
  store.db.close()

  const lines: string[] = []
  const marked = Promise.withResolvers<void>()
  daemon = startDaemon({ dataDir, port: 0, codeCheck: { tickMs: 50 }, log: (line) => {
    lines.push(line)
    if (line.startsWith('code check')) marked.resolve()
  } })
  await marked.promise
  expect(lines.filter((line) => line.startsWith('code check'))).toEqual(['code check marked=1 cleared=0'])
})

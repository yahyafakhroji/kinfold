// Agents that keep their config under XDG_CONFIG_HOME are wired there when it
// is set, since that is the only folder they then read. Uninstall clears that
// folder and ~/.config, where an install that did not see the variable wrote.

import { afterEach, expect, test } from 'bun:test'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { posixOnly } from '../../../../test/platform-guards'
import type { AgentId } from '../../../plugins/agents/profile'
import { profileOf } from '../../../plugins/agents/install-profiles'
import type { Action } from '../../../resources/install-plan/action'
import type { InstallEnv } from '../../../resources/install-plan/env'
import { applyAction } from '../../install/plan'
import { type FakeWorld, createWorld } from '../install/test-support'

let world: FakeWorld | null = null
afterEach(async () => {
  await world?.cleanup()
  world = null
})

const FOLLOWS: readonly (readonly [AgentId, NodeJS.Platform, string])[] = [
  ['opencode', 'darwin', 'opencode'],
  ['opencode', 'linux', 'opencode'],
  ['kilo-code', 'darwin', 'kilo'],
  ['kilo-code', 'linux', 'kilo'],
  ['devin', 'darwin', 'devin'],
  ['devin', 'linux', 'devin'],
  ['zed', 'linux', 'zed'],
]

async function applyAll(env: InstallEnv, actions: readonly Action[]): Promise<void> {
  for (const action of actions) await applyAction(env, action)
}

const written = (actions: readonly Action[]): string[] => actions.flatMap((action) => (action.kind === 'write' ? [action.path] : []))

function filesUnder(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)) : []
}

posixOnly('POSIX paths').each(FOLLOWS)('%s on %s is wired under XDG_CONFIG_HOME, and uninstall clears ~/.config too', async (host, platform, folder) => {
  const w = createWorld({ platform })
  world = w
  const { wiring } = profileOf(host)
  const config = join(w.root, 'xdg')
  const moved: InstallEnv = { ...w.env, xdgConfigHomeEnv: config }

  await applyAll(w.env, await wiring.install(w.env))
  const paths = written(await wiring.install(moved))
  expect(paths.length).toBeGreaterThan(0)
  for (const path of paths) expect(path).toStartWith(`${join(config, folder)}/`)
  await applyAll(moved, await wiring.install(moved))
  expect(wiring.line(moved)).toContain(join(config, folder))
  expect(wiring.state(moved)).toBe('yes')

  const removal = wiring.uninstall(moved)
  await applyAll(moved, removal)
  for (const path of [...filesUnder(config), ...filesUnder(join(w.home, '.config'))]) {
    if (!path.includes('.kinfold-backup-')) expect(readFileSync(path, 'utf8')).not.toContain('kinfold')
  }
  // With the variable naming ~/.config itself, nothing is planned twice.
  const same: InstallEnv = { ...w.env, xdgConfigHomeEnv: join(w.home, '.config') }
  await applyAll(same, await wiring.install(same))
  const targets = wiring.uninstall(same).map((action) => JSON.stringify(action))
  expect(new Set(targets).size).toBe(targets.length)
})

test('a relative XDG_CONFIG_HOME does not count, and Zed on macOS stays in ~/.config', async () => {
  const w = createWorld({ platform: 'darwin' })
  world = w
  const home = join(w.home, '.config')
  for (const host of ['opencode', 'kilo-code', 'devin', 'zed'] as const) {
    for (const path of written(await profileOf(host).wiring.install({ ...w.env, xdgConfigHomeEnv: 'relative' }))) expect(path).toStartWith(home)
  }
  for (const path of written(await profileOf('zed').wiring.install({ ...w.env, xdgConfigHomeEnv: join(w.root, 'xdg') }))) expect(path).toStartWith(home)
})

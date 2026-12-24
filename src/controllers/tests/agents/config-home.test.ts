// Agents that keep their config under XDG_CONFIG_HOME are wired there when it
// is set, since that is the only folder they then read. Uninstall clears that
// folder and ~/.config, where an install that did not see the variable wrote.
// OpenCode also has OPENCODE_CONFIG_DIR, which names its folder outright.

import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { posixOnly } from '../../../../test/platform-guards'
import type { AgentId } from '../../../plugins/agents/profile'
import { profileOf } from '../../../plugins/agents/install-profiles'
import type { Action } from '../../../resources/install-plan/action'
import type { InstallEnv } from '../../../resources/install-plan/env'
import { EXIT_OK, install } from '../../install/install'
import { applyAction } from '../../install/plan'
import { readSetupState } from '../../install/setup/prefill'
import { uninstall } from '../../install/uninstall'
import { type FakeWorld, YES, createWorld } from '../install/test-support'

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

/** Every config file under the folders that still names Kinfold; its backups do not count. */
const stillOurs = (...dirs: string[]): string[] =>
  dirs.flatMap(filesUnder).filter((path) => !path.includes('.kinfold-backup-') && readFileSync(path, 'utf8').includes('kinfold'))

posixOnly('POSIX paths')('an agent wired in ~/.config before is still chosen once XDG_CONFIG_HOME counts, so install --yes moves it over', async () => {
  const w = createWorld({ opencodeVersion: 'opencode v2.1.4', keychainRefs: ['openrouter'] })
  world = w
  expect(await install(w.env, { ...YES, hosts: ['opencode'] })).toBe(EXIT_OK)
  const config = join(w.root, 'xdg')
  const moved: InstallEnv = { ...w.env, xdgConfigHomeEnv: config }
  expect((await readSetupState(moved)).wiredHosts).toEqual(['opencode'])
  expect(await install(moved, YES)).toBe(EXIT_OK)
  expect(profileOf('opencode').wiring.state(moved)).toBe('yes')
  expect(stillOurs(join(config, 'opencode'))).not.toEqual([])
})

posixOnly('POSIX paths').each(['folder', 'agent'] as const)('uninstall finishes when ~/.config leads to XDG_CONFIG_HOME through a linked %s', async (linked) => {
  const w = createWorld({ opencodeVersion: 'opencode v2.1.4', keychainRefs: ['openrouter'] })
  world = w
  const config = join(w.root, 'dotfiles', 'config')
  mkdirSync(join(config, 'opencode'), { recursive: true })
  writeFileSync(join(config, 'opencode', 'opencode.json'), '{\n  "theme": "mine"\n}\n')
  const home = join(w.home, '.config')
  rmSync(home, { recursive: true, force: true })
  if (linked === 'folder') symlinkSync(config, home)
  else {
    mkdirSync(home, { recursive: true })
    symlinkSync(join(config, 'opencode'), join(home, 'opencode'))
  }
  const env: InstallEnv = { ...w.env, xdgConfigHomeEnv: config }
  expect(await install(env, { ...YES, hosts: ['opencode'] })).toBe(EXIT_OK)
  expect(stillOurs(config)).not.toEqual([])
  w.out.length = 0
  expect(await uninstall(env, { dryRun: false, removeCredentials: false })).toBe(EXIT_OK)
  expect(w.out.join('\n')).not.toContain('changed while this was running')
  expect(stillOurs(config)).toEqual([])
  expect(readFileSync(join(config, 'opencode', 'opencode.json'), 'utf8')).toBe('{\n  "theme": "mine"\n}\n')
})

posixOnly('POSIX paths')('with OPENCODE_CONFIG_DIR set, OpenCode is wired in that folder itself, and uninstall clears the other two as well', async () => {
  const w = createWorld({ opencodeVersion: 'opencode v2.1.4', keychainRefs: ['openrouter'] })
  world = w
  const [home, xdg, own] = [join(w.home, '.config', 'opencode'), join(w.root, 'xdg'), join(w.root, 'my-opencode')]
  const viaXdg: InstallEnv = { ...w.env, xdgConfigHomeEnv: xdg }
  const moved: InstallEnv = { ...viaXdg, opencodeConfigDirEnv: own }
  const { wiring } = profileOf('opencode')
  expect(await install(w.env, { ...YES, hosts: ['opencode'] })).toBe(EXIT_OK)
  await applyAll(viaXdg, await wiring.install(viaXdg))

  const paths = written(await wiring.install(moved))
  expect(paths).toContain(join(own, 'opencode.json'))
  for (const path of paths) expect(path).toStartWith(`${own}/`)
  // An agent wired in a folder it no longer reads is still one the user chose, so install --yes moves it over.
  expect((await readSetupState(moved)).wiredHosts).toEqual(['opencode'])
  expect(await install(moved, YES)).toBe(EXIT_OK)
  expect(wiring.state(moved)).toBe('yes')
  expect(wiring.line(moved)).toContain(own)

  expect(await uninstall(moved, { dryRun: false, removeCredentials: false })).toBe(EXIT_OK)
  expect(stillOurs(home, join(xdg, 'opencode'), own)).toEqual([])
})

test('a relative or empty OPENCODE_CONFIG_DIR does not count, no other agent follows it, and nothing is planned twice', async () => {
  const w = createWorld({ platform: 'darwin' })
  world = w
  const home = join(w.home, '.config')
  for (const opencodeConfigDirEnv of ['relative', '']) {
    for (const path of written(await profileOf('opencode').wiring.install({ ...w.env, opencodeConfigDirEnv }))) expect(path).toStartWith(home)
  }
  for (const path of written(await profileOf('kilo-code').wiring.install({ ...w.env, opencodeConfigDirEnv: join(w.root, 'own') }))) expect(path).toStartWith(home)
  const same: InstallEnv = { ...w.env, opencodeConfigDirEnv: join(home, 'opencode') }
  await applyAll(same, await profileOf('opencode').wiring.install(same))
  const planned = profileOf('opencode').wiring.uninstall(same).map((action) => JSON.stringify(action))
  expect(planned.length).toBeGreaterThan(0)
  expect(new Set(planned).size).toBe(planned.length)
})

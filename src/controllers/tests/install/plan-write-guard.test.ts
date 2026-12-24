// A config file the user or an agent also edits is merged at plan time and
// written many steps later (after downloads, a service stop, the program
// copy). A save made in between must not be lost to the planned text.

import { afterEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { posixOnly } from '../../../../test/platform-guards'
import { claudeHookInstallActions, claudeHookUninstallActions } from '../../../plugins/agents/claude-wiring'
import { type InstallEnv, installPaths } from '../../../resources/install-plan/env'
import { readTextOrNull } from '../../../resources/install-plan/files'
import { ChangedSincePlannedError, applyAction, runPlan } from '../../install/plan'
import type { Action } from '../../../resources/install-plan/action'
import { mcpPaths, opencodeMcpInstallActions } from '../../../resources/install-plan/mcp-wiring'
import { hostHookInstallActions, hostHookUninstallActions } from '../../../plugins/agents/host-wiring'
import { INSTALL_PROFILES } from '../../../plugins/agents/install-profiles'
import { tomlHooksActions } from '../../../plugins/agents/families/toml-file'
import { type FakeWorld, createWorld } from './test-support'

let world: FakeWorld | null = null
afterEach(async () => {
  await world?.cleanup()
  world = null
})

const write = (path: string, content: string, before: string | null | undefined): Action => ({ kind: 'write', path, content, mode: 0o600, summary: 'test', ...(before !== undefined ? { before } : {}) })

test('a file saved by someone else after the plan read it is left as it is, and the step fails by name', async () => {
  world = createWorld()
  const path = join(world.root, 'settings.json')
  writeFileSync(path, '{"theirs": 1}\n')
  const planned = write(path, '{"theirs": 1, "ours": true}\n', '{"theirs": 1}\n')
  // The user saves the file while the install downloads and copies.
  writeFileSync(path, '{"theirs": 2, "new": "kept"}\n')
  await expect(applyAction(world.env, planned)).rejects.toThrow(ChangedSincePlannedError)
  expect(readFileSync(path, 'utf8')).toBe('{"theirs": 2, "new": "kept"}\n')
})

test('a file that appeared, or went away, since the plan is not written over either', async () => {
  world = createWorld()
  const appeared = join(world.root, 'appeared.json')
  const planned = write(appeared, '{"ours": true}\n', null)
  writeFileSync(appeared, '{"theirs": 1}\n')
  await expect(applyAction(world.env, planned)).rejects.toThrow(`${appeared} changed while this was running`)
  expect(readFileSync(appeared, 'utf8')).toBe('{"theirs": 1}\n')

  const gone = join(world.root, 'gone.json')
  await expect(applyAction(world.env, write(gone, '{}\n', '{"was": "here"}\n'))).rejects.toThrow(ChangedSincePlannedError)
  expect(existsSync(gone)).toBe(false)
})

test('an unchanged file is written, a new file is made, and a file with no recorded text is written as before', async () => {
  world = createWorld()
  const path = join(world.root, 'settings.json')
  writeFileSync(path, '{"theirs": 1}\n')
  await applyAction(world.env, write(path, '{"theirs": 1, "ours": true}\n', '{"theirs": 1}\n'))
  expect(readFileSync(path, 'utf8')).toBe('{"theirs": 1, "ours": true}\n')
  const fresh = join(world.root, 'fresh.json')
  await applyAction(world.env, write(fresh, '{"ours": true}\n', null))
  expect(readFileSync(fresh, 'utf8')).toBe('{"ours": true}\n')
  // Our own files (the service config, a plugin shim) carry no `before` and are simply replaced.
  await applyAction(world.env, write(fresh, 'replaced\n', undefined))
  expect(readFileSync(fresh, 'utf8')).toBe('replaced\n')
})

test('a file saved as UTF-16 that nobody touched is read as the plan read it, and written', async () => {
  world = createWorld()
  const path = join(world.root, 'profile.ps1')
  const text = '$env:EDITOR = "code"\r\n'
  writeFileSync(path, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]))
  const before = readTextOrNull(path)
  // Decoded, where a plain UTF-8 read of the same bytes is not this text at all.
  expect(before).toContain(text)
  expect(readFileSync(path, 'utf8')).not.toContain(text)
  await applyAction(world.env, write(path, `${text}# kinfold\r\n`, before))
  expect(readFileSync(path, 'utf8')).toBe(`${text}# kinfold\r\n`)
})

test('two steps of one plan may write the same file: the second finds the first one\'s text, which is not a change by someone else', async () => {
  world = createWorld()
  const path = join(world.root, 'opencode.json')
  writeFileSync(path, '{"a": 1}\n')
  await runPlan(world.env, [write(path, '{"a": 1, "b": 2}\n', '{"a": 1}\n'), write(path, '{"a": 1, "b": 2, "c": 3}\n', '{"a": 1}\n')], false)
  expect(readFileSync(path, 'utf8')).toBe('{"a": 1, "b": 2, "c": 3}\n')
  // A third party's save between the two is still caught.
  writeFileSync(path, '{"edited": true}\n')
  await expect(applyAction(world.env, write(path, '{"x": 1}\n', '{"a": 1}\n'))).rejects.toThrow(ChangedSincePlannedError)
})

test('the Claude Code hooks write carries the settings text it was merged from', () => {
  world = createWorld({ claudeVersion: '2.1.310 (Claude Code)' })
  const { claudeSettings } = installPaths(world.env)
  mkdirSync(dirname(claudeSettings), { recursive: true })
  writeFileSync(claudeSettings, '{"model": "opus"}\n')
  const planned = claudeHookInstallActions(world.env).find((action) => action.kind === 'write')
  expect(planned).toMatchObject({ kind: 'write', path: claudeSettings, before: '{"model": "opus"}\n' })
})

// ---- A config that is a symlink, as stow, chezmoi and hand-kept dotfiles folders leave it ----

const isLink = (path: string): boolean => lstatSync(path).isSymbolicLink()

/** `path` as a link into <root>/dotfiles, with the file there holding `text`; null leaves the link dangling. */
function linked(w: FakeWorld, path: string, text: string | null): string {
  const dotfiles = join(w.root, 'dotfiles')
  mkdirSync(dotfiles, { recursive: true })
  mkdirSync(dirname(path), { recursive: true })
  const target = join(dotfiles, 'config')
  if (text !== null) writeFileSync(target, text)
  symlinkSync(target, path)
  return target
}

async function applyAll(env: InstallEnv, actions: readonly Action[]): Promise<void> {
  for (const action of actions) await applyAction(env, action)
}

posixOnly('POSIX paths')('a linked file is written through the link: the link stays and the file it leads to gets the text', async () => {
  world = createWorld()
  const link = join(world.root, 'settings.json')
  const target = linked(world, link, '{"theirs": 1}\n')
  await applyAction(world.env, write(link, '{"theirs": 1, "ours": true}\n', '{"theirs": 1}\n'))
  expect(isLink(link)).toBe(true)
  expect(readFileSync(target, 'utf8')).toBe('{"theirs": 1, "ours": true}\n')
  expect(readdirSync(dirname(target))).toEqual(['config'])
})

posixOnly('POSIX paths')('a chain of links, relative ones among them, is followed to its end and every link stays', async () => {
  world = createWorld()
  const target = join(world.root, 'real', 'settings.json')
  mkdirSync(dirname(target))
  writeFileSync(target, 'old\n')
  mkdirSync(join(world.root, 'middle'))
  const middle = join(world.root, 'middle', 'settings.json')
  symlinkSync('../real/settings.json', middle)
  const link = join(world.root, 'settings.json')
  symlinkSync('middle/settings.json', link)
  await applyAction(world.env, write(link, 'new\n', 'old\n'))
  expect([readlinkSync(link), readlinkSync(middle)]).toEqual(['middle/settings.json', '../real/settings.json'])
  expect(isLink(target)).toBe(false)
  expect(readFileSync(target, 'utf8')).toBe('new\n')
})

posixOnly('POSIX paths')('a link to a file that is not there yet makes that file, through a chain too', async () => {
  world = createWorld()
  const middle = join(world.root, 'middle.json')
  const target = linked(world, middle, null)
  const link = join(world.root, 'settings.json')
  symlinkSync('middle.json', link)
  await applyAction(world.env, write(link, 'new\n', null))
  expect([isLink(link), isLink(middle)]).toEqual([true, true])
  expect(readFileSync(target, 'utf8')).toBe('new\n')
})

posixOnly('POSIX paths')('a linked file saved since the plan, through either name, is left as it is', async () => {
  world = createWorld()
  const link = join(world.root, 'settings.json')
  const target = linked(world, link, 'old\n')
  writeFileSync(target, 'edited in the dotfiles folder\n')
  await expect(applyAction(world.env, write(link, 'new\n', 'old\n'))).rejects.toThrow(ChangedSincePlannedError)
  expect(isLink(link)).toBe(true)
  expect(readFileSync(target, 'utf8')).toBe('edited in the dotfiles folder\n')
})

posixOnly('file modes')('a linked settings.json keeps its link through install and uninstall, and gets its own bytes back', async () => {
  world = createWorld()
  const { claudeSettings } = installPaths(world.env)
  const original = '{\n    "model":   "opus"\n}\n'
  const target = linked(world, claudeSettings, original)
  chmodSync(target, 0o640)
  await applyAll(world.env, claudeHookInstallActions(world.env))
  expect(isLink(claudeSettings)).toBe(true)
  expect(JSON.parse(readFileSync(target, 'utf8'))).toMatchObject({ model: 'opus', hooks: { Stop: [{}] } })
  expect(statSync(target).mode & 0o777).toBe(0o640)
  // The backup is a copy beside the config the agent reads, not a second link to the file just changed.
  const backup = readdirSync(dirname(claudeSettings)).find((name) => name.includes('.kinfold-backup-'))
  if (backup === undefined) throw new Error('no backup was written')
  expect(isLink(join(dirname(claudeSettings), backup))).toBe(false)
  expect(readFileSync(join(dirname(claudeSettings), backup), 'utf8')).toBe(original)

  await applyAll(world.env, claudeHookUninstallActions(world.env))
  expect(isLink(claudeSettings)).toBe(true)
  expect(readFileSync(target, 'utf8')).toBe(original)
})

posixOnly('POSIX paths')('a link whose file Kinfold made keeps the link on uninstall, and the file holds none of ours', async () => {
  world = createWorld()
  const { cursorHooks } = installPaths(world.env)
  const target = linked(world, cursorHooks, null)
  await applyAll(world.env, hostHookInstallActions(world.env, 'cursor'))
  expect(readFileSync(target, 'utf8')).toContain('sessionStart')
  await applyAll(world.env, hostHookUninstallActions(world.env, 'cursor'))
  expect(isLink(cursorHooks)).toBe(true)
  expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ version: 1, hooks: {} })
})

// Root writes anywhere, so there is nothing to refuse.
const asUser = process.getuid?.() === 0 ? test.skip : posixOnly('file modes')

asUser('a link to a file the user cannot write skips that agent with the reason, and changes nothing', async () => {
  const w = createWorld()
  world = w
  const text = '{"model": "opus"}\n'
  const files = [installPaths(w.env).claudeSettings, installPaths(w.env).cursorHooks, mcpPaths(w.env).opencodeConfig, join(w.home, '.kimi-code', 'config.toml'), join(w.home, '.qwen', 'settings.json')]
  const store = join(w.root, 'read-only-store')
  mkdirSync(store)
  writeFileSync(join(store, 'config'), text)
  writeFileSync(join(store, 'config.toml'), 'theme = "dark"\n')
  chmodSync(store, 0o555)
  try {
    for (const file of files) {
      mkdirSync(dirname(file), { recursive: true })
      symlinkSync(join(store, file.endsWith('.toml') ? 'config.toml' : 'config'), file)
    }
    const planned = [
      ...claudeHookInstallActions(w.env),
      ...hostHookInstallActions(w.env, 'cursor'),
      ...opencodeMcpInstallActions(w.env),
      ...tomlHooksActions(w.env, files[3] ?? '', ['Stop'], 'kimi-code'),
      ...(await INSTALL_PROFILES['qwen-code'].wiring.install(w.env)),
    ]
    expect(planned.filter((action) => action.kind === 'write' || action.kind === 'backup')).toEqual([])
    for (const file of files) expect(w.out.some((line) => line.includes('skipped') && line.includes(`${file} is a link to ${store}`) && line.includes('cannot be written'))).toBe(true)
  } finally {
    chmodSync(store, 0o755)
  }
})

posixOnly('POSIX paths')('a link into a folder that is gone, and one that leads back to itself, skip the agent and stay as they are', () => {
  world = createWorld()
  const { claudeSettings, cursorHooks } = installPaths(world.env)
  mkdirSync(dirname(claudeSettings), { recursive: true })
  mkdirSync(dirname(cursorHooks), { recursive: true })
  const gone = join(world.root, 'gone', 'settings.json')
  symlinkSync(gone, claudeSettings)
  symlinkSync('hooks.json', cursorHooks)
  expect([...claudeHookInstallActions(world.env), ...hostHookInstallActions(world.env, 'cursor')]).toEqual([])
  expect(world.out.some((line) => line.includes(`${claudeSettings} is a link to ${gone}, whose folder does not exist`))).toBe(true)
  expect(world.out.some((line) => line.includes(`${cursorHooks} is a link that leads back to itself`))).toBe(true)
  expect([isLink(claudeSettings), isLink(cursorHooks)]).toEqual([true, true])
})

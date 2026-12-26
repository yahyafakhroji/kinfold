import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTempStore } from '../../../resources/tests/observer/test-support'
import { createMcpServer } from '../../mcp/server'
import { wslLinkContent } from '../../wsl/link'
import { NOT_INSTALLED_LINE, type StartInput, UNREADABLE_LINE, linkedDataDir, notInstalledCaller, startMode, unreadableCallerFor } from '../../mcp/start-mode'

let root: string
let installed: string
let copy: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'kinfold-start-mode-')))
  mkdirSync(join(root, 'bin'))
  installed = join(root, 'bin', 'kinfold')
  copy = join(root, 'npx-kinfold')
  writeFileSync(copy, 'copy')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const install = (): void => writeFileSync(installed, 'installed')
const input = (overrides: Partial<StartInput> = {}): StartInput => ({ compiled: true, execPath: copy, installed, handedOver: false, hasMemory: true, ...overrides })

test('a checkout always serves', () => {
  expect(startMode(input({ compiled: false, hasMemory: false }))).toEqual({ kind: 'serve' })
  install()
  expect(startMode(input({ compiled: false }))).toEqual({ kind: 'serve' })
})

test('the installed program serves', () => {
  install()
  expect(startMode(input({ execPath: installed }))).toEqual({ kind: 'serve' })
  expect(startMode(input({ execPath: installed, hasMemory: false }))).toEqual({ kind: 'serve' })
})

test.skipIf(process.platform === 'win32')('the installed program reached through a link serves', () => {
  install()
  const link = join(root, 'linked')
  symlinkSync(installed, link)
  expect(startMode(input({ execPath: link }))).toEqual({ kind: 'serve' })
})

test('another copy hands over to the installed program', () => {
  install()
  expect(startMode(input())).toEqual({ kind: 'hand-over', program: installed })
})

test('a copy that was handed over to never hands over again', () => {
  install()
  expect(startMode(input({ handedOver: true }))).toEqual({ kind: 'serve' })
})

test('memory without a program beside it is served, as in WSL on the Windows folder', () => {
  expect(startMode(input({ hasMemory: true }))).toEqual({ kind: 'serve-copy' })
})

test('no program and no memory is not installed', () => {
  expect(startMode(input({ hasMemory: false }))).toEqual({ kind: 'not-installed' })
})

test('notInstalledCaller answers every tool with the install command', async () => {
  for (const tool of ['search', 'timeline', 'get_observations']) {
    const outcome = await notInstalledCaller(tool, {})
    expect(outcome?.result.isError).toBe(true)
    expect(outcome?.result.content).toEqual([{ type: 'text', text: NOT_INSTALLED_LINE }])
    expect(outcome?.count).toBe(0)
  }
  expect(NOT_INSTALLED_LINE).toContain('npx kinfold install')
  expect(await notInstalledCaller('toString', {})).toBeNull()
})

test('with nothing installed the server still lists its three tools, answers each call with the install command, and creates no folder', async () => {
  const dataDir = join(root, 'data')
  const server = createMcpServer({ dataDir, cwd: root, git: () => null, call: notInstalledCaller })
  const ask = async (method: string, params: object): Promise<Record<string, any>> =>
    (JSON.parse((await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }))) ?? '{}') as { result: Record<string, any> }).result
  try {
    const { tools } = await ask('tools/list', {})
    const names = (tools as { name: string }[]).map((tool) => tool.name).sort()
    expect(names).toEqual(['get_observations', 'search', 'timeline'])
    for (const name of names) {
      const result = await ask('tools/call', { name, arguments: {} })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toBe(NOT_INSTALLED_LINE)
    }
  } finally {
    server.close()
  }
  expect(existsSync(dataDir)).toBe(false)
})

test('a memory this copy cannot read is said to be there, with the command that repairs the install', async () => {
  const dataDir = join(root, 'data')
  // No memory.db: nothing to read, so the usual "No memory yet" is the truth.
  expect(unreadableCallerFor(dataDir)).toBeNull()
  mkdirSync(dataDir)
  writeFileSync(join(dataDir, 'memory.db'), 'encrypted, so not a header this copy can open')
  const caller = unreadableCallerFor(dataDir)
  const outcome = await caller?.('search', {})
  expect(outcome?.result.isError).toBe(true)
  expect(outcome?.result.content).toEqual([{ type: 'text', text: UNREADABLE_LINE }])
  expect(UNREADABLE_LINE).toContain('npx kinfold install')
})

test('a memory this copy can read is left to the reader', () => {
  const temp = openTempStore('kinfold-start-mode-store-')
  try {
    expect(unreadableCallerFor(temp.dataDir)).toBeNull()
  } finally {
    temp.cleanup()
  }
})

test('a distro linked to the Windows memory uses that folder, unless one is configured or this distro has its own', () => {
  const linked = '/mnt/c/Users/me/.kinfold'
  const own = join(root, '.kinfold')
  mkdirSync(join(root, '.kinfold-wsl'))
  writeFileSync(join(root, '.kinfold-wsl', 'wsl-link.json'), wslLinkContent({ windowsDataDir: 'C:\\Users\\me\\.kinfold', dataDir: linked, taskConfig: '/mnt/c/task.json', linkedAt: 1 }))
  const base = { wsl: true, configured: false, dataDir: own, home: root }
  expect(linkedDataDir(base)).toBe(linked)
  expect(linkedDataDir({ ...base, wsl: false })).toBeNull()
  expect(linkedDataDir({ ...base, configured: true })).toBeNull()
  mkdirSync(own)
  expect(linkedDataDir(base)).toBeNull()
  expect(linkedDataDir({ ...base, dataDir: join(root, 'none'), home: join(root, 'elsewhere') })).toBeNull()
})

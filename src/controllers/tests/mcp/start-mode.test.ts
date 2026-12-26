import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMcpServer } from '../../mcp/server'
import { NOT_INSTALLED_LINE, type StartInput, notInstalledCaller, startMode } from '../../mcp/start-mode'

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
  expect(startMode(input({ hasMemory: true }))).toEqual({ kind: 'serve' })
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

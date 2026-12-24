import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { MCP_SERVER_NAME } from '../../../../resources/install-plan/mcp-config'
import { mcpTarget } from '../../../../resources/install-plan/mcp-wiring'
import { type FakeWorld, createWorld } from '../../install/test-support'
import { MCP_HOST_ENV } from '../../../../resources/reads/read-reporter'
import { type JsonAgentFile, jsonAgentFileInstallActions, jsonAgentFileUninstallActions } from '../../../../plugins/agents/families/json-agent'
import { type McpEntrySpec, mcpEntryState } from '../../../../plugins/agents/families/mcp-entry'
import { assertWriterContract, fileWriter } from '../../../../plugins/tests/agents/families/writer-contract.test-support'

let worlds: FakeWorld[] = []
afterEach(async () => {
  for (const w of worlds) await w.cleanup()
  worlds = []
})

const SPEC: McpEntrySpec = {
  path: (env) => join(env.homeDir, '.gemini', 'settings.json'),
  key: 'mcpServers',
  entry: (target, host) => ({ command: target.entry.command, args: target.entry.args, env: { [MCP_HOST_ENV]: host } }),
}

const FILE: JsonAgentFile = { path: SPEC.path, mcp: SPEC }

const OTHER = { command: 'npx', args: ['-y', 'other-server'] }

function setup(text: string | null): { w: FakeWorld; path: string } {
  const w = createWorld()
  worlds.push(w)
  const path = SPEC.path(w.env)
  if (text !== null) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  return { w, path }
}

test('an MCP entry is added under the configured key, a re-run changes nothing, and removal restores the original bytes', () => {
  const userFile = `${JSON.stringify({ theme: 'dark', mcpServers: { other: OTHER } }, null, 2)}\n`
  const { w, path } = setup(userFile)
  const { write, remove } = fileWriter(path, () => jsonAgentFileInstallActions(w.env, 'gemini-cli', FILE), () => jsonAgentFileUninstallActions(w.env, 'gemini-cli', FILE))
  const config = JSON.parse(write(userFile) ?? '{}')
  expect(config.theme).toBe('dark')
  expect(config.mcpServers.other).toEqual(OTHER)
  expect(config.mcpServers[MCP_SERVER_NAME]).toEqual(SPEC.entry(mcpTarget(w.env), 'gemini-cli'))
  expect(mcpEntryState(w.env, SPEC, 'gemini-cli')).toBe('yes')
  assertWriterContract(write, remove, [userFile])
  expect(w.out).toContain(`gemini-cli: MCP server already in ${path}`)
  for (const before of ['{"theme":"dark"}', null]) {
    const fresh = setup(null)
    const writer = fileWriter(fresh.path, () => jsonAgentFileInstallActions(fresh.w.env, 'gemini-cli', FILE), () => jsonAgentFileUninstallActions(fresh.w.env, 'gemini-cli', FILE))
    assertWriterContract(writer.write, writer.remove, [before])
  }
})

test('an entry of ours that runs another path is stale and replaced; one under our name that is not ours is left alone', () => {
  const stale = { mcpServers: { [MCP_SERVER_NAME]: { command: '/old/bun', args: ['/old/checkout/src/controllers/mcp/server.ts'] } } }
  const { w, path } = setup(JSON.stringify(stale))
  expect(mcpEntryState(w.env, SPEC, 'gemini-cli')).toBe('stale')
  expect(jsonAgentFileInstallActions(w.env, 'gemini-cli', FILE).map((action) => action.kind)).toEqual(['backup', 'write'])
  writeFileSync(path, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: OTHER } }))
  expect(mcpEntryState(w.env, SPEC, 'gemini-cli')).toBe('foreign')
  expect(jsonAgentFileInstallActions(w.env, 'gemini-cli', FILE)).toEqual([])
  expect(jsonAgentFileUninstallActions(w.env, 'gemini-cli', FILE)).toEqual([])
  expect(w.out.at(-1)).toContain('not ours')
})

test('a config with comments is refused untouched, with "not plain JSON" in the reason', () => {
  const text = '{\n  "mcpServers": {}, // servers\n}\n'
  const { w, path } = setup(text)
  expect(jsonAgentFileInstallActions(w.env, 'gemini-cli', FILE)).toEqual([])
  expect(jsonAgentFileUninstallActions(w.env, 'gemini-cli', FILE)).toEqual([])
  expect(mcpEntryState(w.env, SPEC, 'gemini-cli')).toBe('unknown')
  expect(readFileSync(path, 'utf8')).toBe(text)
  expect(w.out.filter((line) => line.includes('not plain JSON'))).toHaveLength(2)
})

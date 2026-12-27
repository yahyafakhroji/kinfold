// MCP 2026-07-28 has no handshake: every request names its version and the
// client's capabilities in _meta. The server answers those requests that way
// and keeps answering older clients exactly as before.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { ERROR_CODES, LEGACY_VERSIONS, STATELESS_VERSIONS, TOOLS_TTL_MS } from '../../mcp/protocol'
import { type McpServer, createMcpServer } from '../../mcp/server'
import { VERSION } from '../../../system/version'
import { type McpFixture, NOW, gitForProjectA, openMcpFixture } from './test-support'

const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion'
const CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities'
const META = { [VERSION_KEY]: '2026-07-28', [CAPABILITIES_KEY]: {}, 'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' } }
const SERVER_INFO = { 'io.modelcontextprotocol/serverInfo': { name: 'kinfold', version: VERSION } }

let fixture: McpFixture
let server: McpServer
beforeEach(() => {
  fixture = openMcpFixture()
  server = createMcpServer({ dataDir: fixture.dataDir, cwd: '/work/repo', git: gitForProjectA, now: () => NOW })
})
afterEach(() => {
  server.close()
  fixture.cleanup()
})

interface Reply {
  result?: Record<string, unknown>
  error?: { code: number; message: string; data?: unknown }
}

async function send(method: string, params?: unknown): Promise<Reply> {
  const reply = await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) }))
  if (reply === null) throw new Error('expected a reply')
  return JSON.parse(reply) as Reply
}

describe('a client on 2026-07-28', () => {
  test('server/discover names the versions, the tools capability and how to use the server', async () => {
    const { result } = await send('server/discover', { _meta: META })
    expect(result).toEqual({
      resultType: 'complete',
      supportedVersions: ['2026-07-28'],
      capabilities: { tools: {} },
      instructions: expect.stringContaining('Call search first'),
      ttlMs: TOOLS_TTL_MS,
      cacheScope: 'public',
      _meta: SERVER_INFO,
    })
  })

  test('tools/list needs no handshake and says how long the list may be cached', async () => {
    const { result } = await send('tools/list', { _meta: META })
    expect(result).toMatchObject({ resultType: 'complete', ttlMs: TOOLS_TTL_MS, cacheScope: 'public', _meta: SERVER_INFO })
    expect((result!.tools as { name: string }[]).map((tool) => tool.name)).toEqual(['search', 'timeline', 'get_observations'])
  })

  test('tools/call gives an older client\'s answer plus its result type, and nothing about caching', async () => {
    const call = { name: 'search', arguments: { query: 'parser' } }
    const { result } = await send('tools/call', { ...call, _meta: META })
    const legacy = (await send('tools/call', call)).result
    expect(result).toEqual({ ...legacy, resultType: 'complete', _meta: SERVER_INFO })
    expect((legacy!.structuredContent as { status: string }).status).toBe('ok')
  })

  test('bad arguments stay a tool result with isError; an unknown tool is an error', async () => {
    const { result } = await send('tools/call', { name: 'search', arguments: { query: '' }, _meta: META })
    expect(result).toMatchObject({ resultType: 'complete', isError: true })
    expect((await send('tools/call', { name: 'nope', arguments: {}, _meta: META })).error?.code).toBe(ERROR_CODES.invalidParams)
  })

  test('a version the server lacks is refused with the ones it has', async () => {
    for (const method of ['server/discover', 'tools/list', 'tools/call', 'resources/list']) {
      const { error } = await send(method, { _meta: { ...META, [VERSION_KEY]: '2030-01-01' } })
      expect(error).toEqual({ code: -32022, message: 'Unsupported protocol version', data: { supported: [...STATELESS_VERSIONS], requested: '2030-01-01' } })
    }
  })

  test('a request missing or misspelling a required field is refused', async () => {
    const { [CAPABILITIES_KEY]: _capabilities, ...noCapabilities } = META
    const { [VERSION_KEY]: _version, ...noVersion } = META
    const bad = [noCapabilities, noVersion, { ...META, [VERSION_KEY]: 7 }, { ...META, [CAPABILITIES_KEY]: 'all' }]
    for (const _meta of bad) expect((await send('tools/list', { _meta })).error?.code).toBe(ERROR_CODES.invalidParams)
    for (const params of [undefined, {}, { _meta: {} }]) expect((await send('server/discover', params)).error?.code).toBe(ERROR_CODES.invalidParams)
  })

  test('ping is gone from this version, like any method the server does not know', async () => {
    for (const method of ['ping', 'resources/list']) expect((await send(method, { _meta: META })).error?.code).toBe(ERROR_CODES.methodNotFound)
  })
})

describe('an older client', () => {
  test('gets each version it asks for, and the newest one with a handshake when it asks for another', async () => {
    const negotiated = async (protocolVersion: string) => (await send('initialize', { protocolVersion, capabilities: {} })).result!.protocolVersion
    for (const version of LEGACY_VERSIONS) expect(await negotiated(version)).toBe(version)
    expect(LEGACY_VERSIONS[0]).toBe('2025-11-25')
    expect(await negotiated('2026-07-28')).toBe('2025-11-25')
  })

  test('gets answers with none of the new fields, a progress token in _meta or not', async () => {
    for (const params of [undefined, {}, { _meta: { progressToken: 3 } }]) {
      const { result } = await send('tools/list', params)
      expect(Object.keys(result!)).toEqual(['tools'])
    }
    expect((await send('ping')).result).toEqual({})
  })

  test('is served in the same process as a new one, in either order', async () => {
    expect((await send('tools/list', { _meta: META })).result!.resultType).toBe('complete')
    expect((await send('initialize', { protocolVersion: '2025-06-18' })).result!.protocolVersion).toBe('2025-06-18')
    expect((await send('tools/list')).result!.resultType).toBeUndefined()
    expect((await send('tools/list', { _meta: META })).result!.resultType).toBe('complete')
  })
})

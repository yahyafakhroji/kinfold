// A proxy in the environment must never see what Kinfold sends to its own
// daemon, to the hub or to a local model server: those are plain http and
// carry the daemon's token, prompts and memory. Bun sends even 127.0.0.1
// through HTTP_PROXY unless a request says otherwise.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROXY_IN_THE_WAY } from '../../../system/http/direct'

const DAEMON_ASK = join(import.meta.dir, '../../../resources/context/daemon.ts')
const NUDGE = join(import.meta.dir, '../../../resources/capture/record.ts')

const EXPECTED = [
  '/central/hello', '/central/pair/start', '/context', '/data/retention', '/health', '/llm/api/tags',
  '/llm/v1/chat/completions', '/llm/v1/embeddings', '/metrics/mcp-read', '/read/search', '/read/timeline', '/search/semantic', '/spool/nudge',
]

let dataDir: string
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'kinfold-proxy-'))
})
afterEach(() => rmSync(dataDir, { recursive: true, force: true }))

test('with a proxy set, the daemon, the hub and a local model server are still asked directly', async () => {
  const direct = new Set<string>()
  const proxied: string[] = []
  const target = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
    direct.add(new URL(request.url).pathname)
    return Response.json({ ok: true, pid: process.pid })
  } })
  const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
    proxied.push(new URL(request.url).pathname)
    return Response.json({})
  } })
  try {
    writeFileSync(join(dataDir, 'daemon.json'), JSON.stringify({ pid: process.pid, port: target.port }))
    writeFileSync(join(dataDir, 'daemon.token'), 'a'.repeat(64))
    const { NO_PROXY: _upper, no_proxy: _lower, ...rest } = process.env
    const address = `http://127.0.0.1:${proxy.port}`
    const child = Bun.spawn([process.execPath, join(import.meta.dir, 'proxy-clients.ts'), dataDir, String(target.port)], {
      env: { ...rest, HTTP_PROXY: address, http_proxy: address }, stdout: 'pipe', stderr: 'inherit',
    })
    const ran = (await new Response(child.stdout).text()).trim().split('\n')
    expect(await child.exited).toBe(0)
    expect(ran).toHaveLength(13)
    expect(proxied).toEqual([])
    expect([...direct].sort()).toEqual(EXPECTED)
  } finally {
    await Promise.all([target.stop(true), proxy.stop(true)])
  }
}, 30_000)

/** The Bun this machine's own PATH has may be older than the pinned one: what a host such as OpenCode may still ship. */
test('on a Bun that ignores the option, a plugin sends its prompt and token to neither', async () => {
  writeFileSync(join(dataDir, 'daemon.json'), JSON.stringify({ pid: process.pid, port: 9 }))
  writeFileSync(join(dataDir, 'daemon.token'), 'a'.repeat(64))
  const script = `
    Object.defineProperty(process.versions, 'bun', { value: '1.3.14' })
    const { askDaemon } = await import(${JSON.stringify(DAEMON_ASK)})
    const { nudgeDaemon } = await import(${JSON.stringify(NUDGE)})
    let asked = 0
    globalThis.fetch = async () => { asked += 1; return Response.json({}) }
    const request = { host: 'opencode', cwd: '/', hostSessionId: 's', channel: 'prompt', prompt: 'p' }
    const answer = await askDaemon(${JSON.stringify(dataDir)}, request, 1000, (url, init) => fetch(url, init))
    const nudge = await nudgeDaemon(${JSON.stringify(dataDir)})
    console.log(JSON.stringify({ asked, answer: answer.reason, nudge: nudge.reason }))`
  const child = Bun.spawn([process.execPath, '-e', script], { env: { ...process.env, HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '' }, stdout: 'pipe', stderr: 'inherit' })
  expect(JSON.parse(await new Response(child.stdout).text())).toEqual({ asked: 0, answer: PROXY_IN_THE_WAY, nudge: PROXY_IN_THE_WAY })
}, 30_000)

test.each(['src/controllers/cli/kinfold.ts', 'src/controllers/mcp/server.ts', 'src/controllers/daemon/main.ts', 'src/resources/observer/once.ts'])('from source on such a Bun, %s stops before it sends anything', async (entry) => {
  const preload = join(dataDir, 'old-bun.ts')
  writeFileSync(preload, "Object.defineProperty(process.versions, 'bun', { value: '1.3.14' })")
  const child = Bun.spawn([process.execPath, '--preload', preload, join(import.meta.dir, '../../../..', entry), '--data-dir', dataDir], {
    env: { ...process.env, HTTP_PROXY: 'http://127.0.0.1:9', HOME: dataDir, USERPROFILE: dataDir, KINFOLD_PORT: '0' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 20_000,
  })
  expect(await new Response(child.stderr).text()).toContain('use Bun 1.4.4 or newer')
  expect(await child.exited).toBe(1)
}, 30_000)

// The clients proxy.test.ts runs, in a process of their own because Bun takes
// HTTP_PROXY from the environment. Every one goes through the real fetch.
// Arguments: the data folder and the port of the server that plays the daemon,
// the hub and the local model server.

import { askDaemon } from '../../../resources/context/daemon'
import { nudgeDaemon } from '../../../resources/capture/record'
import { listOllamaModels } from '../../../resources/observer/free-models'
import { postJson } from '../../../resources/observer/runners/http-core'
import { createReadReporter } from '../../../resources/reads/read-reporter'
import { probeLocalLlmDims } from '../../../resources/vectors/local-llm-embedder'
import { callHub, pairWithHub } from '../../central/client'
import { newKeyPair } from '../../central/keys'
import { centralToolCaller } from '../../central/mcp-caller'
import { daemonCall } from '../../data-control/cli'
import { checkHealth } from '../../install/daemon-client'
import type { InstallEnv } from '../../../resources/install-plan/env'
import { createSemanticClient } from '../../mcp/semantic-client'
import { daemonToolCaller } from '../../wsl/daemon-tools'

const dataDir = process.argv[2]!
const port = Number(process.argv[3])
const local = `http://127.0.0.1:${port}/llm/v1`
const realFetch = (url: string, init?: RequestInit): Promise<Response> => fetch(url, init)
const env = { dataDir, fetch: realFetch }

const reporter = createReadReporter({ dataDir, host: 'codex' })
const clients: Record<string, () => Promise<unknown>> = {
  'hook nudge': () => nudgeDaemon(dataDir, 5_000),
  'hook context': () => askDaemon(dataDir, { host: 'codex', cwd: '/', hostSessionId: 's', channel: 'session_start' }, 5_000, realFetch),
  'read report': () => (reporter.report({ tool: 'search', returnedIds: [], ms: 1 } as unknown as Parameters<typeof reporter.report>[0]), Bun.sleep(50).then(() => reporter.settled())),
  'semantic search': () => createSemanticClient({ dataDir })({ query: 'q', project: null, k: 1, filters: { type: null, host: null, evidence: null } }),
  'device read': () => centralToolCaller({ dataDir, cwd: '/' })('search', {}),
  'wsl read': () => daemonToolCaller({ dataDir, cwd: '/' })('timeline', {}),
  health: () => checkHealth(env as unknown as InstallEnv, port),
  'data command': () => daemonCall(env, 'GET', '/data/retention'),
  'hub call': () => callHub({ hub: '127.0.0.1', port, hubPublicKey: newKeyPair().publicKey, deviceId: 'dev-1', privateKey: newKeyPair().privateKey, version: '0.6.0' }, '/central/hello', {}),
  'hub pairing': () => pairWithHub({ dataDir, hub: '127.0.0.1', port, code: 'KF-ABCD-EFGH', version: '0.6.0' }),
  'local embedding': () => probeLocalLlmDims({ url: local, model: 'm' }),
  'local model list': () => listOllamaModels(realFetch, local),
  'local observer': () => postJson({ fetch: realFetch, url: `${local}/chat/completions`, headers: {}, body: {}, timeoutMs: 5_000, label: 'local' }),
}

for (const [name, run] of Object.entries(clients)) {
  // The stand-in's answers mean nothing to most clients; only where the request went counts.
  await run().catch(() => {})
  console.log(name)
}

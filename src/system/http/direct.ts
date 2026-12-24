// For a request to this machine or to the hub. Those are plain http, and Bun
// sends plain http through HTTP_PROXY when it is set, 127.0.0.1 included: the
// proxy would read the token, prompts and memory, and the daemon would never
// be asked. Requests to the internet leave this out and use the proxy.

/** Spread into a request's options; tools/source-rules checks that every daemon and hub call does. */
export const DIRECT = { proxy: false } as const

/** The first Bun known to honour `proxy: false`; 1.3.14 ignores it. */
const HONOURS_DIRECT = '1.4.4'

export const PROXY_IN_THE_WAY = 'HTTP_PROXY is set and this runtime cannot go around it; add 127.0.0.1 to NO_PROXY'

type Env = Readonly<Record<string, string | undefined>>

/** Node reads the proxy variables only when told to, and then ignores `proxy: false`, an option of Bun's. */
function nodeReadsProxy(env: Env, execArgv: readonly string[]): boolean {
  const flags = [...(env.NODE_OPTIONS ?? '').split(/\s+/), ...execArgv]
  return env.NODE_USE_ENV_PROXY === '1' || flags.includes('--use-env-proxy')
}

function bunIgnoresDirect(bun: string): boolean {
  return Bun.semver.order(bun, HONOURS_DIRECT) < 0
}

function proxySet(env: Env): boolean {
  return Boolean(env.HTTP_PROXY || env.http_proxy)
}

/**
 * True when a proxy would read a request to 127.0.0.1 in spite of DIRECT, so
 * it must not be sent. Kinfold's own programs carry a Bun that honours it; a
 * plugin runs in whatever Bun or Node (`bun` is null) its host ships.
 */
export function proxyWouldRead(env: Env = process.env, bun: string | null = process.versions.bun ?? null, execArgv: readonly string[] = process.execArgv): boolean {
  if (!(bun === null ? nodeReadsProxy(env, execArgv) : bunIgnoresDirect(bun))) return false
  if (!proxySet(env)) return false
  // Set twice, the two can differ, and which one the runtime reads is not ours to guess: each has to exempt this machine.
  const lists = [env.no_proxy, env.NO_PROXY].filter((list) => list !== undefined)
  return lists.length === 0 || !lists.every((list) => list.split(',').some((entry) => ['127.0.0.1', '*'].includes(entry.trim())))
}

/**
 * For the entries of a source checkout, which run on whatever Bun is
 * installed: throws where DIRECT would be ignored, before anything is sent.
 * NO_PROXY does not help, since the hub is another address than 127.0.0.1.
 */
export function requireDirect(env: Env = process.env, bun: string = process.versions.bun): void {
  if (!bunIgnoresDirect(bun) || !proxySet(env)) return
  throw new Error(`HTTP_PROXY is set and Bun ${bun} sends requests to this machine through it; use Bun ${HONOURS_DIRECT} or newer`)
}

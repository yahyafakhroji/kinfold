// For a request to this machine or to the hub. Those are plain http, and Bun
// sends plain http through HTTP_PROXY when it is set, 127.0.0.1 included: the
// proxy would read the token, prompts and memory, and the daemon would never
// be asked. Requests to the internet leave this out and use the proxy.

/** Spread into a request's options; tools/source-rules checks that every daemon and hub call does. */
export const DIRECT = { proxy: false } as const

/** The first Bun known to honour `proxy: false`; 1.3.14 ignores it. */
const HONOURS_DIRECT = '1.4.4'

export const PROXY_IN_THE_WAY = 'HTTP_PROXY is set and this Bun cannot go around it; add 127.0.0.1 to NO_PROXY'

/**
 * True when a proxy would read a request to 127.0.0.1 in spite of DIRECT, so
 * it must not be sent. Kinfold's own programs carry a Bun that honours it; a
 * plugin runs in whatever Bun its host ships. Other runtimes read no proxy
 * from the environment.
 */
export function proxyWouldRead(env: Readonly<Record<string, string | undefined>> = process.env, bun: string | undefined = process.versions.bun): boolean {
  if (bun === undefined || Bun.semver.order(bun, HONOURS_DIRECT) >= 0) return false
  if (!(env.HTTP_PROXY || env.http_proxy)) return false
  // Set twice, the two can differ, and which one the runtime reads is not ours to guess: each has to exempt this machine.
  const lists = [env.no_proxy, env.NO_PROXY].filter((list) => list !== undefined)
  return lists.length === 0 || !lists.every((list) => list.split(',').some((entry) => ['127.0.0.1', '*'].includes(entry.trim())))
}

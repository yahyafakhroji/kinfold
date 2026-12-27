// Waits until npm serves every platform package of a version:
// `bun tools/npm-ready.ts <version>`.
//
// npm accepts an upload and then takes minutes to list it and serve its file,
// in no fixed order. The launcher names the platform packages as optional, so
// an install that finds the launcher first succeeds without a program and then
// says there is no build for the machine. release.yml runs this between the two.

import { errorMessage } from '../src/system/errors'
import { NPM_TARGETS } from './pack-npm'

const REGISTRY = 'https://registry.npmjs.org'
/** The slowest package of 0.8.0 took under 10 minutes. */
export const WAIT_LIMIT_MS = 30 * 60_000
const PAUSE_MS = 15_000
const REQUEST_TIMEOUT_MS = 20_000

/** True when npm lists the version, as `npm install` reads it, and answers for its file. */
async function isServed(name: string, version: string, ask: typeof fetch): Promise<boolean> {
  try {
    const listing = await ask(`${REGISTRY}/${name.replaceAll('/', '%2f')}`, { headers: { accept: 'application/vnd.npm.install-v1+json' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    const { versions } = await listing.json() as { versions?: Record<string, { dist?: { tarball?: string } }> }
    const tarball = versions?.[version]?.dist?.tarball
    if (tarball === undefined) return false
    const file = await ask(tarball, { headers: { range: 'bytes=0-0' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    await file.body?.cancel()
    return file.ok
  } catch {
    // Offline, a timeout or an error page: not there yet, and the caller asks again.
    return false
  }
}

/** The platform packages npm does not serve yet, in publishing order. */
export async function missingFromNpm(version: string, ask: typeof fetch = fetch): Promise<string[]> {
  const names = NPM_TARGETS.map((target) => target.packageName)
  const served = await Promise.all(names.map((name) => isServed(name, version, ask)))
  return names.filter((_, index) => !served[index])
}

export interface WaitOptions {
  fetch?: typeof fetch
  log?: (line: string) => void
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  limitMs?: number
}

/** Asks until every package is served or the limit passes; returns what is still missing. */
export async function waitForNpm(version: string, options: WaitOptions = {}): Promise<string[]> {
  const { log = console.log, now = Date.now, sleep = (ms) => Bun.sleep(ms), limitMs = WAIT_LIMIT_MS } = options
  const startedAt = now()
  for (;;) {
    const missing = await missingFromNpm(version, options.fetch)
    if (missing.length === 0 || now() - startedAt >= limitMs) return missing
    log(`npm does not serve ${missing.join(', ')} at ${version} yet`)
    await sleep(PAUSE_MS)
  }
}

if (import.meta.main) {
  const version = process.argv[2]
  if (version === undefined || version === '') {
    process.stderr.write('usage: bun tools/npm-ready.ts <version>\n')
    process.exit(1)
  }
  try {
    const missing = await waitForNpm(version)
    if (missing.length > 0) {
      process.stderr.write(`npm still does not serve ${missing.join(', ')} at ${version}. Run the failed job again once it does; what is published is skipped.\n`)
      process.exit(1)
    }
    process.stdout.write(`npm serves every platform package at ${version}\n`)
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`)
    process.exit(1)
  }
}

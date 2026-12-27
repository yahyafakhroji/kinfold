import { describe, expect, test } from 'bun:test'
import { NPM_TARGETS } from './pack-npm'
import { missingFromNpm, waitForNpm } from './npm-ready'

const NAMES = NPM_TARGETS.map((target) => target.packageName)
const tarball = (name: string): string => `https://registry.npmjs.org/${name}/-/file-1.2.3.tgz`

/** A registry that lists and serves a package only while the two answers say so. */
function registry(listed: (name: string) => boolean, served: (name: string) => boolean): { fetch: typeof fetch; asked: { url: string; headers: Headers }[] } {
  const asked: { url: string; headers: Headers }[] = []
  const answer = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    asked.push({ url, headers: new Headers(init?.headers) })
    const name = NAMES.find((each) => url === tarball(each) || url === `https://registry.npmjs.org/${each.replaceAll('/', '%2f')}`)!
    if (url.endsWith('.tgz')) return new Response(served(name) ? 'x' : 'Not found', { status: served(name) ? 206 : 404 })
    return Response.json({ versions: listed(name) ? { '1.2.3': { dist: { tarball: tarball(name) } } } : { '1.2.2': {} } })
  }
  return { fetch: answer as typeof fetch, asked }
}

describe('missingFromNpm', () => {
  test('a package counts only when npm lists the version and serves its file', async () => {
    const [first, second] = NAMES as [string, string]
    const { fetch } = registry((name) => name !== first, (name) => name !== second)
    expect(await missingFromNpm('1.2.3', fetch)).toEqual([first, second])
    expect(await missingFromNpm('1.2.3', registry(() => true, () => true).fetch)).toEqual([])
  })

  test('it reads the listing npm install reads, and only the first byte of a file', async () => {
    const { fetch, asked } = registry(() => true, () => true)
    await missingFromNpm('1.2.3', fetch)
    expect(asked).toHaveLength(NAMES.length * 2)
    for (const { url, headers } of asked) {
      if (url.endsWith('.tgz')) expect(headers.get('range')).toBe('bytes=0-0')
      else expect(headers.get('accept')).toBe('application/vnd.npm.install-v1+json')
    }
  })

  test('an answer that is no answer counts as missing', async () => {
    const down = (async () => { throw new Error('offline') }) as unknown as typeof fetch
    const html = (async () => new Response('<html>')) as unknown as typeof fetch
    expect(await missingFromNpm('1.2.3', down)).toEqual(NAMES)
    expect(await missingFromNpm('1.2.3', html)).toEqual(NAMES)
  })
})

describe('waitForNpm', () => {
  test('waits until every package is there', async () => {
    let round = 0
    let slept = 0
    const { fetch } = registry(() => true, (name) => name !== NAMES[0] || round >= 3)
    const left = await waitForNpm('1.2.3', { fetch, log: () => {}, now: () => slept, sleep: async (ms) => { round += 1; slept += ms } })
    expect(left).toEqual([])
    expect(round).toBe(3)
  })

  test('gives up after its limit and names what is missing', async () => {
    let at = 0
    const { fetch } = registry(() => true, (name) => name !== NAMES[0])
    const left = await waitForNpm('1.2.3', { fetch, log: () => {}, now: () => at, sleep: async (ms) => { at += ms }, limitMs: 60_000 })
    expect(left).toEqual([NAMES[0]!])
    expect(at).toBeGreaterThanOrEqual(60_000)
  })
})

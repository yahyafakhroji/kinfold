// Every request to this machine or to the hub is plain http, and Bun hands
// those to HTTP_PROXY when one is set, token and prompt included. So each one
// spreads DIRECT (src/system/http/direct.ts) into its options.

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, sep } from 'node:path'

const SRC = join(import.meta.dir, '..', '..', 'src')
const CALL = /\b(?:fetch|fetchFn|postRead)\(\s*(?=[`'"]http:\/\/|`\$\{(?:daemon\.)?base\}|`\$\{baseUrl\()/g

/** The call's text up to its closing bracket. */
function callAt(text: string, start: number): string {
  let depth = 0
  for (let i = text.indexOf('(', start); i < text.length; i += 1) {
    if (text[i] === '(') depth += 1
    if (text[i] === ')' && (depth -= 1) === 0) return text.slice(start, i + 1)
  }
  return text.slice(start)
}

export function requestsTo(text: string): string[] {
  return [...text.matchAll(CALL)].map((match) => callAt(text, match.index))
}

test('the scan finds a call with a literal address, a base and the hub, and leaves other calls alone', () => {
  expect(requestsTo("fetch('http://127.0.0.1:1/x', { a: f(1) }); env.fetch(`${daemon.base}/y`); fetchFn(`${baseUrl(h, p)}/z`, {}); fetch(url, init)"))
    .toEqual(["fetch('http://127.0.0.1:1/x', { a: f(1) })", 'fetch(`${daemon.base}/y`)', 'fetchFn(`${baseUrl(h, p)}/z`, {})'])
})

test('every request to the daemon or the hub goes around a proxy', () => {
  let seen = 0
  const hits: string[] = []
  for (const file of new Bun.Glob('**/*.ts').scanSync({ cwd: SRC })) {
    const path = file.split(sep).join('/')
    // The dashboard runs in a browser, which has no such option.
    if (path.includes('tests/') || path.startsWith('ui/')) continue
    for (const call of requestsTo(readFileSync(join(SRC, file), 'utf8'))) {
      seen += 1
      if (!/\.\.\.DIRECT\b|proxy: false/.test(call)) hits.push(`${path}: ${call.split('\n')[0]}`)
    }
  }
  expect(seen).toBeGreaterThan(15)
  expect(hits, `requests a proxy would see:\n${hits.join('\n')}`).toEqual([])
})

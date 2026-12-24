import { expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { builtProfiles } from '../src/plugins/agents/install-profiles'
import { README_PATH, recallOf } from './gen-agent-table'
import { ART_DIR, RECALL_P95_MS, THEMES, renderArt, renderBanner } from './readme-art'

const read = (path: string): string => readFileSync(path, 'utf8').replaceAll('\r\n', '\n')

test('the artwork files are current; run `bun tools/readme-art.ts` after changing them', () => {
  for (const [name, svg] of renderArt()) expect({ name, current: read(join(ART_DIR, name)) === svg }).toEqual({ name, current: true })
})

test('the banner draws one line for each agent that can recall memory', () => {
  const recalling = builtProfiles().filter((profile) => recallOf(profile) !== 'none').length
  expect(renderBanner('light').match(/<rect /g)).toHaveLength(recalling)
})

test('the recall picture shows the p95 figures on the performance page', () => {
  const page = read(join(import.meta.dir, '..', 'docs', 'performance.md'))
  const recall = page.split('## Prompt-time recall')[1]!
  for (const [runner, ms] of RECALL_P95_MS) {
    expect(recall).toMatch(new RegExp(`^\\| ${runner} \\| \\d+ ms \\| ${ms} ms \\|`, 'm'))
  }
})

test('the banner ends its loop on the frame it started from and holds still under reduced motion', () => {
  const banner = renderBanner('dark')
  for (const [, body] of banner.matchAll(/@keyframes \w+\{((?:[^{}]+\{[^}]*\})+)\}/g)) {
    const first = body!.match(/^0%\{([^}]*)\}/)?.[1]
    const last = body!.match(/100%\{([^}]*)\}$/)?.[1]
    expect(first).toBeDefined()
    expect(last).toBe(first)
  }
  expect(banner.indexOf('@media (prefers-reduced-motion: no-preference)')).toBeLessThan(banner.indexOf('@keyframes'))
})

test('the banner is the same when the system rounds cos and acos differently in the last digit', () => {
  const banner = renderBanner('light')
  const { cos, acos } = Math
  for (const nudge of [1 + 2 ** -52, 1 - 2 ** -53]) {
    const spies = [spyOn(Math, 'cos').mockImplementation((x) => cos(x) * nudge), spyOn(Math, 'acos').mockImplementation((x) => acos(x) * nudge)]
    try {
      expect(renderBanner('light') === banner).toBe(true)
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  }
})

test('README.md shows each picture in both themes', () => {
  const readme = read(README_PATH)
  for (const [name] of renderArt()) expect(readme).toContain(`assets/readme/${name}`)
  expect(THEMES).toEqual(['light', 'dark'])
})

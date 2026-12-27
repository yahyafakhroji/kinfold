import { expect, test } from 'bun:test'
import type { Impact } from '../../../../dashboard/src/lib/types'
import { fakeDaemon, useDom } from '../test/dom'

useDom()

const impact = (change: Partial<Impact> = {}): Impact => ({
  window: '7d', since: 1, countingSince: null, context: [], observer: [], embedding: { calls: 0, texts: 0 },
  holdout: { on: true, hosts: ['claude-code'], comparison: { minSample: 30, basis: 'all', ready: { heldOut: 4, normal: 51 }, leftOut: 1_200 } },
  measured: [['claude-code', { status: 'no-difference', perTurn: 12, low: -40, high: 60, heldOut: 40, normal: 400 }]],
  measuredProjects: {
    tooFew: 3,
    projects: [
      { host: 'claude-code', projectKey: 'a', project: 'big\u202Eapp', result: { status: 'no-difference', perTurn: 300, low: -1_900, high: 2_400, heldOut: 40, normal: 400 } },
      { host: 'claude-code', projectKey: 'b', project: 'saver', result: { status: 'saving', perTurn: 2_000, low: 500, high: 3_100, heldOut: 31, normal: 200 } },
      { host: 'claude-code', projectKey: 'c', project: 'coster', result: { status: 'cost', perTurn: -900, low: -1_500, high: -100, heldOut: 30, normal: 100 } },
    ],
  },
  saved: { measured: { tokens: 0, sessions: 2 }, estimate: { tokens: 0, sessions: 0, partial: false } }, ...change,
})

async function open(value: Partial<Impact>) {
  const { render } = await import('@testing-library/react/pure')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { RouterProvider, createMemoryHistory } = await import('@tanstack/react-router')
  const { makeRouter } = await import('../../../../dashboard/src/router')
  globalThis.fetch = fakeDaemon({
    '/memory/impact': { body: { value, asOf: Date.now(), refreshing: false } },
    '/data/display': { body: { showRecall: true, holdout: true, holdoutHosts: ['claude-code'] } },
    '/central/status': { body: { role: 'local' } },
    '/update': { body: { notice: null, release: null, install: null } },
  }).fetch as typeof fetch
  return render(<QueryClientProvider client={new QueryClient()}><RouterProvider router={makeRouter(createMemoryHistory({ initialEntries: ['/impact'] }) as never) as never} /></QueryClientProvider>)
}

test('while every turn is compared, the page says so and how far it is from the better comparison', async () => {
  const page = await open(impact())
  expect((await page.findByText(/compares every turn for now/)).textContent).toContain('Kinfold has 51 normal turns and 4 held back so far, and needs 30 of each.')
  expect(page.getByText(/1,200 turns are left out/)).toBeDefined()
})

test('once only turns with memory are compared, the page says that instead', async () => {
  const page = await open(impact({ holdout: { on: true, hosts: ['claude-code'], comparison: { minSample: 30, basis: 'memory-ready', ready: { heldOut: 30, normal: 300 }, leftOut: 0 } } }))
  expect(await page.findByText(/compares only turns where Kinfold had memory to give/)).toBeDefined()
  expect(page.queryByText(/compares every turn for now/)).toBeNull()
  expect(page.queryByText(/left out/)).toBeNull()
})

test('each project with its own result has a row, in words and with its range', async () => {
  const page = await open(impact())
  const table = await page.findByRole('table', { name: 'Result by project' })
  const rows = [...table.querySelectorAll('tbody tr')].map((row) => [...row.querySelectorAll('th, td')].map((cell) => cell.textContent))
  expect(rows).toEqual([
    ['bigapp', 'No measurable saving yet', '-1,900 to 2,400', '440'],
    ['saver', 'Saved about 2,000', '500 to 3,100', '231'],
    ['coster', 'Cost about 900 more', '-1,500 to -100', '130'],
  ])
  expect(page.getByText(/3 more projects have too few turns/)).toBeDefined()
})

test('an answer from a hub that does not send the new parts still shows the page', async () => {
  const { measuredProjects: _, ...older } = impact({ holdout: { on: true, hosts: ['claude-code'] } })
  const page = await open(older)
  expect(await page.findByText(/no measurable saving yet/)).toBeDefined()
  expect(page.queryByRole('table', { name: 'Result by project' })).toBeNull()
})

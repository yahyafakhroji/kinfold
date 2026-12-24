import { expect, test } from 'bun:test'
import type { MemoryDetail } from '../../../../dashboard/src/lib/types'
import { type Route, fakeDaemon, useDom } from '../test/dom'

useDom()

const memory = (id: number): MemoryDetail => ({
  id, type: 'discovery', title: `Memory number ${id}`, narrative: `Body of ${id}`, facts: [], files: [], evidence: 'user-stated', projectKey: 'k', projectName: 'kinfold', host: 'opencode', device: null,
  occurredAt: 1, recallCount: 0, sessionId: null, contradictedBy: null, links: [],
}) as unknown as MemoryDetail
const row = (id: number) => ({ id, title: `Memory number ${id}`, project: 'kinfold', type: 'discovery', occurredAt: 1, host: 'opencode', device: null, recallCount: 0, contradicted: false })

/** The Memory page at `at`, over a daemon that holds memories 1 and 2 until they are purged. */
async function open(at: string, change: Record<string, Route | ((init: RequestInit | undefined) => Route)> = {}) {
  const { fireEvent, render, waitFor } = await import('@testing-library/react/pure')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { RouterProvider, createMemoryHistory } = await import('@tanstack/react-router')
  const { makeRouter } = await import('../../../../dashboard/src/router')
  const gone = new Set<number>()
  const detail = (id: number) => (): Route => (gone.has(id) ? { status: 404, body: { error: 'no such memory' } } : { body: memory(id) })
  const daemon = fakeDaemon({
    '/memory/list/memories': () => ({ body: { rows: [1, 2].filter((id) => !gone.has(id)).map(row), total: 2 - gone.size, page: 1, pageSize: 50, sort: 'age', dir: 'desc' } }),
    '/memory/observations/1': detail(1),
    '/memory/observations/2': detail(2),
    '/data/purge': (init) => {
      const body = JSON.parse(String(init?.body)) as { observation: number; dryRun: boolean }
      if (!body.dryRun) gone.add(body.observation)
      return { body: { dryRun: body.dryRun, counts: { observations: 1 } } }
    },
    '/memory/facets': { body: { projects: [], hosts: [], types: [] } },
    '/memory/list/devices': { body: { rows: [] } },
    '/memory/overview': { body: { value: { recordsSince: 1 }, asOf: 1, refreshing: false } },
    '/central/status': { body: { role: 'local' } },
    '/update': { body: { notice: null, release: null, install: null } },
    ...change,
  })
  globalThis.fetch = daemon.fetch as typeof fetch
  const router = makeRouter(createMemoryHistory({ initialEntries: [at] }) as unknown as Parameters<typeof makeRouter>[0])
  // As the app keeps them: an answer is fresh for 30 s, so a cached one is shown without asking.
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: false } } })
  const screen = render(<QueryClientProvider client={client}><RouterProvider router={router as never} /></QueryClientProvider>)
  const go = (id: number | undefined): Promise<void> => router.navigate({ to: '/memory', search: id === undefined ? {} : { open: id } } as never)
  const count = (path: string): number => daemon.calls.filter((call) => call.path === path).length
  // A yes or no: a failed expect on an element prints the whole page.
  const shown = (text: string): boolean => screen.queryByText(text) !== null
  return { screen, daemon, count, shown, go, fireEvent, waitFor }
}

test('the Forget confirmation belongs to the memory it was asked for: another one starts at the first step', async () => {
  const { screen, daemon, go, fireEvent } = await open('/memory?open=2')
  await screen.findByText('Body of 2')
  await go(1)
  await screen.findByText('Body of 1')
  fireEvent.click(screen.getByRole('button', { name: 'Forget this memory…' }))
  expect(await screen.findByRole('button', { name: 'Forget it' })).toBeDefined()
  // Memory 2 is still cached, so the panel changes over with no loading step in between.
  await go(2)
  await screen.findByText('Body of 2')
  expect(screen.queryByRole('button', { name: 'Forget it' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Forget this memory…' })).toBeDefined()
  expect(daemon.calls.filter((call) => call.path === '/data/purge').map((call) => call.body)).toEqual([{ observation: 1, dryRun: true }])
})

test('a forgotten memory is not shown again from the cache: its page and the project list ask the daemon again', async () => {
  const { screen, count, shown, go, fireEvent, waitFor } = await open('/memory?open=1')
  await screen.findByText('Body of 1')
  fireEvent.click(screen.getByRole('button', { name: 'Forget this memory…' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Forget it' }))
  await waitFor(() => expect(shown('Body of 1')).toBe(false))
  await waitFor(() => expect(count('/memory/facets')).toBe(2))
  const asked = count('/memory/observations/1')
  await go(1)
  expect(await screen.findByText('no such memory')).toBeDefined()
  expect(shown('Body of 1')).toBe(false)
  expect(count('/memory/observations/1')).toBeGreaterThan(asked)
})

test('forgetting leaves the panel alone when another memory was opened meanwhile', async () => {
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  const { screen, go, fireEvent, waitFor } = await open('/memory?open=1')
  const answer = globalThis.fetch
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (String(init?.body).includes('"dryRun":false')) await gate
    return answer(input, init)
  }) as unknown as typeof fetch
  await screen.findByText('Body of 1')
  fireEvent.click(screen.getByRole('button', { name: 'Forget this memory…' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Forget it' }))
  await go(2)
  await screen.findByText('Body of 2')
  release()
  await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Memory number 1' }).length).toBe(0))
  expect(screen.getByText('Body of 2')).toBeDefined()
})

/** What a model could have copied out of tool output: a right-to-left override in the middle. */
const turned = (text: string): string => `${text} \u202Edesrever`
const straight = (text: string): string => `${text} desrever`

test('no stored text on the Memory page can reorder what stands around it', async () => {
  const hostile = { ...memory(1), title: turned('title'), narrative: turned('narrative'), facts: [turned('fact')], files: [turned('file')], projectName: turned('project'), links: [{ id: 2, kind: 'confirms', direction: 'outgoing', title: turned('linked') }] }
  const { screen } = await open('/memory?open=1', {
    '/memory/list/memories': { body: { rows: [{ ...row(1), title: turned('title'), project: turned('project') }], total: 1, page: 1, pageSize: 50, sort: 'age', dir: 'desc' } },
    '/memory/observations/1': { body: hostile },
    '/memory/facets': { body: { projects: [{ value: 'p', label: turned('filter'), observations: 1 }], hosts: [], types: [] } },
  })
  await screen.findByText(straight('narrative'))
  await screen.findByText(straight('filter'))
  expect(document.body.textContent).not.toContain('\u202E')
  for (const text of ['title', 'narrative', 'fact', 'file', 'project', 'linked']) {
    const found = screen.getAllByText(straight(text))
    expect({ text, isolated: found.every((element) => element.tagName === 'BDI') }).toEqual({ text, isolated: true })
  }
})

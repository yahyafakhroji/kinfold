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

const FACETS = { body: { projects: [{ value: 'org/a', label: 'a', observations: 3 }, { value: 'org/b', label: 'b', observations: 1 }], hosts: [], types: [] } }

test('Add a memory saves the text for the chosen project and opens it', async () => {
  const { screen, daemon, fireEvent } = await open('/memory?project=org/b', { '/memory/facets': FACETS, '/data/memories': { body: { id: 2, already: false, hidden: 1, projectKey: 'org/b', projectName: 'b' } } })
  fireEvent.click(await screen.findByRole('button', { name: 'Add a memory' }))
  const save = screen.getByRole('button', { name: 'Save memory' }) as HTMLButtonElement
  expect(save.disabled).toBe(true)
  fireEvent.change(screen.getByLabelText('What should agents know?'), { target: { value: 'Use tabs' } })
  fireEvent.click(save)
  await screen.findByText('Body of 2')
  expect(daemon.calls.find((call) => call.path === '/data/memories')?.body).toEqual({ text: 'Use tabs', project: 'org/b' })
  expect(screen.getByRole('status').textContent).toContain('1 secret in the text was hidden')
})

test('a refused text stays in the box, with the reason', async () => {
  const { screen, fireEvent } = await open('/memory?project=org/b', { '/memory/facets': FACETS, '/data/memories': { status: 400, body: { error: 'text must be at most 4000 characters' } } })
  fireEvent.click(await screen.findByRole('button', { name: 'Add a memory' }))
  fireEvent.change(screen.getByLabelText('What should agents know?'), { target: { value: 'Too long' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save memory' }))
  expect(await screen.findByText(/at most 4000 characters/)).toBeDefined()
  expect((screen.getByLabelText('What should agents know?') as HTMLTextAreaElement).value).toBe('Too long')
})

test('Correct starts from the old words, sends the new ones, and opens the correction', async () => {
  const { screen, daemon, fireEvent } = await open('/memory?open=1', { '/data/memories/1/correct': { body: { id: 2, replaced: 1, hidden: 0, projectKey: 'k' } } })
  await screen.findByText('Body of 1')
  fireEvent.click(screen.getByRole('button', { name: 'Correct this memory' }))
  const box = screen.getByLabelText('What is true?') as HTMLTextAreaElement
  expect(box.value).toBe('Memory number 1')
  fireEvent.change(box, { target: { value: 'The other way round' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save correction' }))
  await screen.findByText('Body of 2')
  expect(daemon.calls.find((call) => call.path === '/data/memories/1/correct')?.body).toEqual({ text: 'The other way round' })
})

test('a corrected memory says so and can be brought back; one an agent replaced has no undo', async () => {
  const corrected = { ...memory(1), contradictedBy: 2, correctedByUser: true }
  const { screen, daemon, fireEvent, waitFor } = await open('/memory?open=1', { '/memory/observations/1': { body: corrected }, '/data/memories/1/undo': { body: { removed: 2, restored: 1 } } })
  await screen.findByText('Body of 1')
  expect(screen.getByText(/You corrected this memory/)).toBeDefined()
  expect(screen.queryByRole('button', { name: 'Correct this memory' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Undo the correction' }))
  await waitFor(() => expect(daemon.calls.some((call) => call.path === '/data/memories/1/undo')).toBe(true))

  const other = await open('/memory?open=1', { '/memory/observations/1': { body: { ...memory(1), contradictedBy: 2, correctedByUser: false } } })
  await other.screen.findAllByText('Body of 1')
  expect(other.screen.getAllByText(/A newer memory replaced/).length).toBeGreaterThan(0)
})

test('Pin asks the daemon and the panel then offers Unpin; a full project says which are pinned', async () => {
  let pinned = false
  const { screen, daemon, fireEvent } = await open('/memory?open=1', {
    '/memory/list/memories': () => ({ body: { rows: [{ ...row(1), pinned }], total: 1, page: 1, pageSize: 50, sort: 'age', dir: 'desc' } }),
    '/memory/observations/1': () => ({ body: { ...memory(1), pinned } }),
    '/data/memories/1/pin': () => { pinned = true; return { body: { id: 1, changed: true, pinned: 1, limit: 10 } } },
  })
  await screen.findByText('Body of 1')
  expect(screen.queryByText('Pinned')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Pin this memory' }))
  expect(await screen.findByRole('button', { name: 'Unpin' })).toBeDefined()
  expect((await screen.findAllByText('Pinned')).length).toBe(2)
  expect(daemon.calls.filter((call) => call.path === '/data/memories/1/pin').length).toBe(1)
})

test('a refused pin says why', async () => {
  const { screen, fireEvent } = await open('/memory?open=1', { '/data/memories/1/pin': { status: 409, body: { error: 'kinfold already has 10 pinned memories' } } })
  await screen.findByText('Body of 1')
  fireEvent.click(screen.getByRole('button', { name: 'Pin this memory' }))
  expect(await screen.findByText(/already has 10 pinned memories/)).toBeDefined()
})

test('a replaced memory has no Pin', async () => {
  const { screen } = await open('/memory?open=1', { '/memory/observations/1': { body: { ...memory(1), contradictedBy: 2, pinned: true } } })
  await screen.findByText('Body of 1')
  expect(screen.queryByRole('button', { name: 'Pin this memory' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull()
})

test('on a central device both are off and name the hub', async () => {
  const { screen } = await open('/memory?open=1', { '/central/status': { body: { role: 'device', hub: 'mini' } } })
  await screen.findByText('Body of 1')
  await screen.findAllByText(/kept on mini/)
  expect((screen.getByRole('button', { name: 'Add a memory' }) as HTMLButtonElement).disabled).toBe(true)
  expect((screen.getByRole('button', { name: 'Correct this memory' }) as HTMLButtonElement).disabled).toBe(true)
  expect((screen.getByRole('button', { name: 'Pin this memory' }) as HTMLButtonElement).disabled).toBe(true)
})

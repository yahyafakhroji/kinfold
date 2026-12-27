import { expect, test } from 'bun:test'
import type { Measured, Overview } from '../../../../dashboard/src/lib/types'
import { fakeDaemon, useDom } from '../test/dom'

useDom()

const overview = (change: Partial<Overview> = {}): Overview => ({
  memories: 294, projects: 3, sessions: 60, week: { sessions: 20, prompts: 42, promptsWithMemory: 37 },
  saved: { measured: { tokens: 182_000, sessions: 12 }, estimate: { tokens: 3_000, sessions: 4, partial: false } }, failing: [], recordsSince: 1, ...change,
})
const result = (status: 'saving' | 'cost' | 'no-difference'): [string, Measured][] => [['claude-code', { status, perTurn: status === 'cost' ? -900 : 2_000, low: 1, high: 2, heldOut: 40, normal: 372 }]]

test('the app opens on the overview and says Kinfold is working, in sentences first', async () => {
  const { render } = await import('@testing-library/react/pure')
  const { QueryClientProvider } = await import('@tanstack/react-query')
  const { RouterProvider, createMemoryHistory } = await import('@tanstack/react-router')
  const { makeRouter, queryClient } = await import('../../../../dashboard/src/router')
  const daemon = fakeDaemon({
    '/memory/overview': { body: { value: overview(), asOf: Date.now(), refreshing: false } },
    '/memory/impact?window=7d': { body: { value: { measured: result('saving') }, asOf: Date.now(), refreshing: false } },
    '/memory/list/activity': { body: { rows: [{ id: 1, at: Date.now(), kind: 'save', host: 'opencode', projectKey: 'k', project: 'datum-ui', sessionId: 1, device: null, count: 4, detail: null }], total: 1, page: 1, pageSize: 50, sort: 'time', dir: 'desc' } },
    '/restore/status': { body: { state: 'idle', step: null, lines: [], error: null, kept: null, lastBackupAt: Date.now() } },
    '/data/pause': { body: { paused: false, until: null } },
    '/central/status': { body: { role: 'local' } },
    '/update': { body: { notice: null, release: null, install: null } },
    '/memory/list/devices': { body: { rows: [] } },
  })
  globalThis.fetch = daemon.fetch as typeof fetch
  const screen = render(<QueryClientProvider client={queryClient}><RouterProvider router={makeRouter(createMemoryHistory({ initialEntries: ['/'] }))} /></QueryClientProvider>)
  expect(await screen.findByText('Kinfold is working.')).toBeDefined()
  expect(await screen.findByText(/It saved about 182,000 tokens, measured from 412 of your turns/)).toBeDefined()
  expect(await screen.findByText('OpenCode in datum-ui: 4 new memories saved')).toBeDefined()
  expect(screen.getByRole('navigation', { name: 'Dashboard pages' })).toBeDefined()
  // Every request is a read: opening the overview changes nothing.
  expect(daemon.calls.every((call) => call.method === 'GET')).toBe(true)
})

test('the switch pauses saving and recall, offers an end, and starts them again', async () => {
  const { fireEvent, render, waitFor } = await import('@testing-library/react/pure')
  const { QueryClientProvider } = await import('@tanstack/react-query')
  const { RouterProvider, createMemoryHistory } = await import('@tanstack/react-router')
  const { makeRouter, queryClient } = await import('../../../../dashboard/src/router')
  queryClient.clear()
  let pause: { paused: boolean; until: number | null } = { paused: false, until: null }
  const daemon = fakeDaemon({
    '/memory/overview': { body: { value: overview(), asOf: Date.now(), refreshing: false } },
    '/memory/impact?window=7d': { body: { value: { measured: result('saving') }, asOf: Date.now(), refreshing: false } },
    '/memory/list/activity': { body: { rows: [], total: 0, page: 1, pageSize: 50, sort: 'time', dir: 'desc' } },
    '/restore/status': { body: { state: 'idle', step: null, lines: [], error: null, kept: null, lastBackupAt: Date.now() } },
    '/data/pause': (init) => {
      const change = init?.method === 'PUT' ? JSON.parse(String(init.body)) : null
      if (change !== null) pause = { paused: change.paused, until: change.minutes === undefined ? null : Date.now() + change.minutes * 60_000 }
      return { body: pause }
    },
    '/central/status': { body: { role: 'local' } },
    '/update': { body: { notice: null, release: null, install: null } },
    '/memory/list/devices': { body: { rows: [] } },
  })
  globalThis.fetch = daemon.fetch as typeof fetch
  const screen = render(<QueryClientProvider client={queryClient}><RouterProvider router={makeRouter(createMemoryHistory({ initialEntries: ['/'] }))} /></QueryClientProvider>)
  const puts = () => daemon.calls.filter((call) => call.method === 'PUT').map((call) => call.body)
  const control = await screen.findByRole('switch', { name: 'Save and recall on this computer' })
  expect(control.getAttribute('aria-checked')).toBe('true')
  expect(screen.queryByLabelText('Start again')).toBeNull()

  fireEvent.click(control)
  expect(await screen.findByText('Kinfold is paused.')).toBeDefined()
  expect(screen.queryByText('Kinfold is working.')).toBeNull()
  fireEvent.change(screen.getByLabelText('Start again'), { target: { value: '60' } })
  await waitFor(() => expect(puts()).toEqual([{ paused: true }, { paused: true, minutes: 60 }]))
  expect(await screen.findByRole('option', { name: / \d\d:\d\d$/ })).toBeDefined()

  fireEvent.click(screen.getByRole('switch', { name: 'Save and recall on this computer' }))
  expect(await screen.findByText('Kinfold is working.')).toBeDefined()
  expect(puts().at(-1)).toEqual({ paused: false })

  // Paused in a terminal meanwhile: coming back to the page shows it at once.
  pause = { paused: true, until: null }
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
  expect(await screen.findByText('Kinfold is paused.')).toBeDefined()
})

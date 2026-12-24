import { expect, test } from 'bun:test'
import { type Route, fakeDaemon, useDom, watchDownloads } from '../test/dom'

useDom()

test('the daemon log is a download with a ticket of its own, and a refusal is said on the page', async () => {
  const { fireEvent, render, waitFor } = await import('@testing-library/react/pure')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { RouterProvider, createMemoryHistory } = await import('@tanstack/react-router')
  const { makeRouter } = await import('../../../../dashboard/src/router')
  const world: { ticket: Route } = { ticket: { body: { ticket: 'one-use', expiresInMs: 60_000 } } }
  const daemon = fakeDaemon({
    '/memory/list/activity': { body: { rows: [], total: 0, page: 1, pageSize: 50, sort: 'time', dir: 'desc' } },
    '/memory/list/devices': { body: { rows: [] } },
    '/memory/overview': { body: { value: { recordsSince: 1 }, asOf: 1, refreshing: false } },
    '/central/status': { body: { role: 'local' } },
    '/update': { body: { notice: null, release: null, install: null } },
    '/dashboard/download': () => world.ticket,
  })
  globalThis.fetch = daemon.fetch as typeof fetch
  const started = watchDownloads()
  const router = makeRouter(createMemoryHistory({ initialEntries: ['/activity'] }) as never)
  const page = render(<QueryClientProvider client={new QueryClient()}><RouterProvider router={router as never} /></QueryClientProvider>)
  const button = await page.findByRole('button', { name: 'Download the daemon log' })
  fireEvent.click(button)
  await waitFor(() => expect(started).toEqual([{ href: '/dashboard/daemon-log?ticket=one-use', download: true }]))
  expect(daemon.calls.filter((call) => call.method === 'POST')).toEqual([{ path: '/dashboard/download', method: 'POST', body: { path: '/dashboard/daemon-log' } }])
  world.ticket = { status: 500, body: { error: 'internal error' } }
  fireEvent.click(button)
  await waitFor(() => expect(page.queryAllByText('internal error').length).toBe(1))
  expect(started.length).toBe(1)
})

import { expect, test } from 'bun:test'
import { type Route, fakeDaemon, useDom } from '../test/dom'

useDom()

test('Sign out ends the session and forgets the page key, then goes to the login page; a failed one keeps both', async () => {
  const { fireEvent, render, waitFor } = await import('@testing-library/react/pure')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { RouterProvider, createMemoryHistory } = await import('@tanstack/react-router')
  const { makeRouter } = await import('../../../../dashboard/src/router')
  const { navigation } = await import('../../../../dashboard/src/lib/api')
  const { readPageKey, savePageKey } = await import('../../../../dashboard/src/lib/page-key')
  const went: string[] = []
  navigation.assign = (path) => void went.push(path)
  const world: { logout: Route } = { logout: { status: 500, body: { error: 'internal error' } } }
  globalThis.fetch = fakeDaemon({
    '/dashboard/logout': () => world.logout,
    '/memory/list/activity': { body: { rows: [], total: 0, page: 1, pageSize: 50, sort: 'time', dir: 'desc' } },
    '/memory/list/devices': { body: { rows: [] } },
    '/central/status': { body: { role: 'local' } },
    '/update': { body: { notice: null, release: null, install: null } },
  }).fetch as typeof fetch
  savePageKey('key-1')
  const router = makeRouter(createMemoryHistory({ initialEntries: ['/activity'] }) as never)
  const page = render(<QueryClientProvider client={new QueryClient()}><RouterProvider router={router as never} /></QueryClientProvider>)
  const button = await page.findByRole('button', { name: 'Sign out' })
  fireEvent.click(button)
  await waitFor(() => expect(page.queryAllByText('internal error').length).toBe(1))
  expect(readPageKey()).toBe('key-1')
  expect(went).toEqual([])
  world.logout = { status: 204, body: null }
  fireEvent.click(button)
  await waitFor(() => expect(went).toEqual(['/dashboard/login']))
  expect(readPageKey()).toBeNull()
})

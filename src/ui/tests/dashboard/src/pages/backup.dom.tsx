import { expect, test } from 'bun:test'
import type { RestoreStatus } from '../../../../dashboard/src/lib/types'
import { type Route, fakeDaemon, useDom, watchDownloads } from '../test/dom'

useDom()

const status = (change: Partial<RestoreStatus>): RestoreStatus => ({ state: 'idle', step: null, lines: [], error: null, kept: { replacedAt: 1 }, lastBackupAt: null, ...change })
const RUNNING = status({ state: 'running', step: 'close' })
const FAILED = status({ state: 'failed', error: 'the recovery code does not open this backup' })
const DONE = status({ state: 'done', lines: ['the old store is kept'] })
const MANIFEST = { createdAt: 1, kinfoldVersion: '0.6.0', schemaVersion: 1, encrypted: false, bytes: 10 }

/** The Backup page over a daemon whose restore stands as `now` says; `drop` makes the next status asks fail as a lost connection does. */
async function open(start: RestoreStatus) {
  const { fireEvent, render, waitFor } = await import('@testing-library/react/pure')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { BackupPage } = await import('../../../../dashboard/src/pages/backup')
  const world = { now: start, drop: 0, ticket: { body: { ticket: 'one-use', expiresInMs: 60_000 } } as Route }
  const daemon = fakeDaemon({
    '/restore/status': (): Route => {
      if (world.drop > 0) {
        world.drop -= 1
        throw new TypeError('connection lost')
      }
      return { body: world.now }
    },
    '/restore/upload': { body: { upload: 'u1', manifest: MANIFEST } },
    '/restore': () => {
      world.now = RUNNING
      return { status: 202, body: { started: true } }
    },
    '/central/status': { body: { role: 'local' } },
    '/dashboard/download': (): Route => world.ticket,
  })
  globalThis.fetch = daemon.fetch as typeof fetch
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const screen = render(<QueryClientProvider client={client}><BackupPage /></QueryClientProvider>)
  const says = (text: string | RegExp): boolean => screen.queryAllByText(text).length > 0
  const asked = (): number => daemon.calls.filter((call) => call.path === '/restore/status').length
  const disabled = (name: string): boolean => (screen.getByRole('button', { name }) as HTMLButtonElement).disabled
  return { screen, world, client, says, asked, disabled, fireEvent, waitFor, calls: daemon.calls }
}

const PATIENT = { timeout: 5_000 }

test('a page opened while a restore runs follows it to its failure, with nothing to press meanwhile', async () => {
  const { screen, world, says, disabled, fireEvent, waitFor } = await open(RUNNING)
  await waitFor(() => expect(says(/A restore is running/)).toBe(true))
  fireEvent.click(screen.getByLabelText('Replace the memory in use with the kept one'))
  fireEvent.change(screen.getByLabelText('Backup file (.kfb)'), { target: { files: [new File(['x'], 'a.kfb')] } })
  expect(disabled('Switch back')).toBe(true)
  expect(disabled('Read the backup')).toBe(true)
  // One lost answer on the way does not end the watch.
  world.drop = 1
  world.now = FAILED
  await waitFor(() => expect(says(/the recovery code does not open this backup/)).toBe(true), PATIENT)
  expect(says(/A restore is running/)).toBe(false)
  expect(disabled('Switch back')).toBe(false)
}, 15_000)

test('a page opened while a restore runs says when it is done and asks for everything again', async () => {
  const { world, client, says, waitFor } = await open(RUNNING)
  await waitFor(() => expect(says(/A restore is running/)).toBe(true))
  client.setQueryData(['/memory/facets'], {})
  world.now = DONE
  await waitFor(() => expect(says('the old store is kept')).toBe(true), PATIENT)
  expect(client.getQueryState(['/memory/facets'])?.isInvalidated).toBe(true)
}, 15_000)

test('a restore that failed before the page was opened is still told; one that ended well is not news', async () => {
  const failed = await open(FAILED)
  await failed.waitFor(() => expect(failed.says(/the recovery code does not open this backup/)).toBe(true))
  failed.screen.unmount()
  const done = await open(DONE)
  await done.waitFor(() => expect(done.says('No backup made yet.')).toBe(true))
  expect(done.says('the old store is kept')).toBe(false)
  // Nothing runs, so nothing is asked again.
  await new Promise((resolve) => setTimeout(resolve, 900))
  expect(done.asked()).toBe(1)
}, 15_000)

test('a restore started here outlives lost answers and tells its end once', async () => {
  const { screen, world, says, fireEvent, waitFor } = await open(status({}))
  fireEvent.change(await screen.findByLabelText('Backup file (.kfb)'), { target: { files: [new File(['x'], 'a.kfb')] } })
  fireEvent.click(screen.getByRole('button', { name: 'Read the backup' }))
  fireEvent.click(await screen.findByLabelText('Replace the memory on this computer with this backup'))
  world.drop = 2
  fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
  await waitFor(() => expect(says(/Closing the memory store/)).toBe(true), PATIENT)
  expect(says(/did not answer/)).toBe(false)
  world.now = FAILED
  await waitFor(() => expect(screen.queryAllByText(/the recovery code does not open this backup/).length).toBe(1), PATIENT)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(screen.queryAllByText(/the recovery code does not open this backup/).length).toBe(1)
}, 20_000)

test('a restore the page lost sight of is picked up again when the daemon answers', async () => {
  const { screen, world, says, fireEvent, waitFor } = await open(status({}))
  fireEvent.change(await screen.findByLabelText('Backup file (.kfb)'), { target: { files: [new File(['x'], 'a.kfb')] } })
  fireEvent.click(screen.getByRole('button', { name: 'Read the backup' }))
  fireEvent.click(await screen.findByLabelText('Replace the memory on this computer with this backup'))
  world.drop = 6
  fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
  await waitFor(() => expect(says(/did not answer/)).toBe(true), { timeout: 8_000 })
  await waitFor(() => expect(says(/A restore is running/)).toBe(true), PATIENT)
  world.now = DONE
  await waitFor(() => expect(says('the old store is kept')).toBe(true), PATIENT)
}, 25_000)

test('Download a backup asks for a ticket and hands the file to the browser, which never puts it in the page', async () => {
  const { screen, says, calls, fireEvent, waitFor } = await open(status({}))
  const started = watchDownloads()
  fireEvent.click(await screen.findByRole('button', { name: 'Download a backup' }))
  await waitFor(() => expect(started).toEqual([{ href: '/backup?ticket=one-use', download: true }]))
  expect(calls.filter((call) => call.method === 'POST')).toEqual([{ path: '/dashboard/download', method: 'POST', body: { path: '/backup' } }])
  // The page itself never asks for the file: a backup can be larger than a tab may hold.
  expect(calls.some((call) => call.path.startsWith('/backup'))).toBe(false)
  expect(document.querySelectorAll('a[download]').length).toBe(0)
  expect(says(/did not answer/)).toBe(false)
})

test('a download that cannot start says why, and none can start while a restore runs', async () => {
  const { screen, world, says, fireEvent, waitFor } = await open(status({}))
  const started = watchDownloads()
  world.ticket = { status: 500, body: { error: 'internal error' } }
  fireEvent.click(await screen.findByRole('button', { name: 'Download a backup' }))
  await waitFor(() => expect(says('internal error')).toBe(true))
  expect(started).toEqual([])
  screen.unmount()
  const busy = await open(RUNNING)
  await busy.waitFor(() => expect(busy.disabled('Download a backup')).toBe(true))
})

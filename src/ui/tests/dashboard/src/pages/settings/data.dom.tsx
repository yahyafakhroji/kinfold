import { expect, test } from 'bun:test'
import { type Route, fakeDaemon, useDom } from '../../test/dom'

useDom()

const NONE = { rows: 0, bytes: 0 }
const RETENTION = { retention: { events: 30, prompts: null, observations: null, summaries: null }, warnBytes: 1 }
const REMOVES = 'See what this removes'

/** The settings section over a fake daemon that holds the answers to `held` until release() lets them go. */
async function open(held: string | null) {
  const { fireEvent, render, waitFor, within } = await import('@testing-library/react/pure')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { DataSection } = await import('../../../../../dashboard/src/pages/settings/data')
  const daemon = fakeDaemon({
    '/data/size': { body: { totalBytes: 1, warnBytes: 2, overWarn: false, warning: null, parts: [] } },
    '/data/retention': (init): Route => (init?.method === 'PUT' ? { body: { preview: { tables: { events: { rows: 12, bytes: 1 }, prompts: NONE, observations: NONE, summaries: NONE } } } } : { body: RETENTION }),
    '/data/purge': { body: { counts: { observations: 2 } } },
    '/memory/facets': { body: { projects: [{ value: 'a', label: 'Project A', observations: 2 }, { value: 'b', label: 'Project B', observations: 9 }], hosts: [], types: [] } },
    '/central/status': { body: { role: 'local' } },
  })
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const answer = await daemon.fetch(input, init)
    if (input === held && init?.method !== 'GET') await gate
    return answer
  }) as unknown as typeof fetch
  const client = new QueryClient()
  const screen = render(<QueryClientProvider client={client}><DataSection /></QueryClientProvider>)
  const sent = (path: string) => daemon.calls.filter((call) => call.path === path && call.method !== 'GET').map((call) => call.body)
  const settle = async (): Promise<void> => {
    release()
    await waitFor(() => expect(client.isMutating()).toBe(0))
  }
  return { screen, daemon, client, sent, settle, fireEvent, waitFor, within }
}

test('counts that arrive after another project was picked are not shown for it, and Remove is not offered', async () => {
  const { screen, sent, settle, fireEvent, waitFor, within } = await open('/data/purge')
  const bulk = within(screen.getByText('Remove records in bulk').closest('details')!)
  await bulk.findByText('Project B')
  fireEvent.change(bulk.getByLabelText('Project'), { target: { value: 'a' } })
  fireEvent.click(bulk.getByRole('button', { name: REMOVES }))
  await waitFor(() => expect(sent('/data/purge')).toEqual([{ project: 'a', dryRun: true }]))
  fireEvent.change(bulk.getByLabelText('Project'), { target: { value: 'b' } })
  await settle()
  expect(bulk.queryByText(/This removes/)).toBeNull()
  expect(bulk.queryByRole('button', { name: 'Remove' })).toBeNull()
  // Asked for the project now chosen, the counts and the button come up as before.
  fireEvent.click(bulk.getByRole('button', { name: REMOVES }))
  expect(await bulk.findByText('This removes 2 memories.')).toBeDefined()
  fireEvent.click(bulk.getByRole('button', { name: 'Remove' }))
  await waitFor(() => expect(sent('/data/purge').at(-1)).toEqual({ project: 'b', dryRun: false }))
})

test('a preview of 30 days that arrives after the days were changed offers no Save', async () => {
  const { screen, sent, settle, fireEvent, waitFor } = await open('/data/retention')
  const days = await screen.findByLabelText('Memories (days)')
  const form = days.closest('form')!
  fireEvent.change(days, { target: { value: '30' } })
  fireEvent.submit(form)
  await waitFor(() => expect(sent('/data/retention').length).toBe(1))
  fireEvent.change(days, { target: { value: '3' } })
  await settle()
  expect(screen.queryByText(/Saving removes/)).toBeNull()
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  fireEvent.submit(form)
  expect(await screen.findByText('Saving removes, right away: 12 captured events.')).toBeDefined()
  expect(screen.getByRole('button', { name: 'Save' })).toBeDefined()
})

test('after a bulk removal or a saved retention, nothing kept from before is shown again', async () => {
  const { screen, daemon, client, fireEvent, waitFor, within } = await open(null)
  const facets = () => daemon.calls.filter((call) => call.path === '/memory/facets').length
  const kept = (): void => {
    client.setQueryData(['/memory/observations', 7], { title: 'an old memory' })
    client.setQueryData(['/update'], { notice: 'shown once' })
  }
  const bulk = within(screen.getByText('Remove records in bulk').closest('details')!)
  await bulk.findByText('Project A')
  kept()
  fireEvent.change(bulk.getByLabelText('Project'), { target: { value: 'a' } })
  fireEvent.click(bulk.getByRole('button', { name: REMOVES }))
  fireEvent.click(await bulk.findByRole('button', { name: 'Remove' }))
  await waitFor(() => expect(facets()).toBe(2))
  expect(client.getQueryData(['/memory/observations', 7])).toBeUndefined()
  // Only what shows stored records: the update notice, which the daemon gives once, stays.
  expect(client.getQueryData<unknown>(['/update'])).toEqual({ notice: 'shown once' })

  kept()
  fireEvent.submit(screen.getByLabelText('Memories (days)').closest('form')!)
  fireEvent.click(await screen.findByRole('button', { name: 'Save' }))
  await waitFor(() => expect(facets()).toBe(3))
  expect(client.getQueryData(['/memory/observations', 7])).toBeUndefined()
})

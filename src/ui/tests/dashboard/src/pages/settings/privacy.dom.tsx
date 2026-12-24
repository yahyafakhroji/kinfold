import { expect, test } from 'bun:test'
import { fakeDaemon, useDom } from '../../test/dom'

useDom()

const FINDING = { id: 5, rule: 'aws-key', table: 'prompts', rowId: '9', field: 'text', foundAt: 1, matches: 1, action: 'pending' }

async function open(resolveStatus = 200) {
  const { fireEvent, render, waitFor } = await import('@testing-library/react/pure')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { PrivacySection } = await import('../../../../../dashboard/src/pages/settings/privacy')
  const daemon = fakeDaemon({
    '/data/display': { body: { showRecall: true, holdout: false, holdoutHosts: [] } },
    '/data/findings': { body: { findings: [FINDING], pendingByRule: { 'aws-key': 1 } } },
    '/data/findings/5/resolve': { status: resolveStatus, body: resolveStatus === 200 ? {} : { error: 'the store is busy' } },
    '/central/status': { body: { role: 'local' } },
  })
  globalThis.fetch = daemon.fetch as typeof fetch
  const client = new QueryClient()
  const screen = render(<QueryClientProvider client={client}><PrivacySection /></QueryClientProvider>)
  const resolves = () => daemon.calls.filter((call) => call.path === '/data/findings/5/resolve')
  return { screen, client, resolves, fireEvent, waitFor }
}

test('a double click on "Remove the record…" only asks for the confirmation; a click of its own removes it', async () => {
  const { screen, resolves, fireEvent, waitFor } = await open()
  fireEvent.click(await screen.findByRole('button', { name: 'Remove the record…' }), { detail: 1 })
  // The confirmation takes the first button's place, so the second click of a double click lands on it.
  fireEvent.click(screen.getByRole('button', { name: 'Remove it for good' }), { detail: 2 })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(resolves()).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Remove it for good' }), { detail: 1 })
  await waitFor(() => expect(resolves().map((call) => call.body)).toEqual([{ action: 'purge' }]))
})

test('the keyboard can confirm, and a removal that failed asks again from the first step', async () => {
  const { screen, resolves, fireEvent } = await open(500)
  fireEvent.click(await screen.findByRole('button', { name: 'Remove the record…' }), { detail: 0 })
  fireEvent.click(screen.getByRole('button', { name: 'Remove it for good' }), { detail: 0 })
  expect(await screen.findByText('the store is busy')).toBeDefined()
  expect(resolves().length).toBe(1)
  expect(screen.getByRole('button', { name: 'Remove the record…' })).toBeDefined()
  expect(screen.queryByRole('button', { name: 'Remove it for good' })).toBeNull()
})

test('a removed record is dropped from what the other pages kept', async () => {
  const { screen, client, fireEvent, waitFor } = await open()
  client.setQueryData(['/memory/observations', 9], { title: 'holds the secret' })
  fireEvent.click(await screen.findByRole('button', { name: 'Remove the record…' }))
  fireEvent.click(screen.getByRole('button', { name: 'Remove it for good' }))
  await waitFor(() => expect(client.getQueryData(['/memory/observations', 9])).toBeUndefined())
})

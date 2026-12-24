import { expect, test } from 'bun:test'
import { fakeDaemon, useDom } from '../test/dom'

useDom()

const turned = (text: string): string => `${text} \u202Edesrever`
const straight = (text: string): string => `${text} desrever`
const SESSION = { id: 1, project: turned('project'), projectKey: 'k', host: 'opencode', device: null, startedAt: 1, prompts: 1, promptsWithMemory: 1, saved: { kind: 'none' }, startMemories: 0 }
const TURN = {
  id: 1, at: 1, prompt: turned('prompt'), reply: turned('reply'), expired: false, heldOut: false, late: false, recallKnown: true,
  recalled: [{ id: 5, title: turned('recalled') }], saved: [{ id: 6, title: turned('saved') }], summary: { request: turned('asked'), learned: null, completed: null, nextSteps: null },
}

test('no stored text of a session can reorder what stands around it', async () => {
  const { render } = await import('@testing-library/react/pure')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { RouterProvider, createMemoryHistory } = await import('@tanstack/react-router')
  const { makeRouter } = await import('../../../../dashboard/src/router')
  globalThis.fetch = fakeDaemon({
    '/memory/list/sessions': { body: { rows: [SESSION], total: 1, page: 1, pageSize: 50, sort: 'started', dir: 'desc' } },
    '/memory/sessions/1': { body: SESSION },
    '/memory/sessions/1/turns': { body: { turns: [TURN], nextAfter: null } },
    '/memory/facets': { body: { projects: [], hosts: [], types: [] } },
    '/memory/list/devices': { body: { rows: [] } },
    '/memory/overview': { body: { value: { recordsSince: 1 }, asOf: 1, refreshing: false } },
    '/central/status': { body: { role: 'local' } },
    '/update': { body: { notice: null, release: null, install: null } },
  }).fetch as typeof fetch
  const open = (at: string) => render(<QueryClientProvider client={new QueryClient()}><RouterProvider router={makeRouter(createMemoryHistory({ initialEntries: [at] }) as never) as never} /></QueryClientProvider>)
  const list = open('/sessions')
  expect((await list.findByText(straight('project'))).tagName).toBe('BDI')
  expect(document.body.textContent).not.toContain('\u202E')
  list.unmount()
  const page = open('/sessions/1')
  await page.findByText(straight('prompt'))
  expect(document.body.textContent).not.toContain('\u202E')
  for (const text of ['prompt', 'reply', 'recalled', 'saved', 'asked']) expect({ text, tag: page.getByText(straight(text)).tagName }).toEqual({ text, tag: 'BDI' })
})

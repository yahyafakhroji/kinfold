import { expect, test } from 'bun:test'
import { fakeDaemon, useDom } from '../test/dom'

useDom()

interface Row {
  id: number
  title: string
}

async function render(search: Record<string, unknown>, rows: Row[], total = rows.length) {
  const { render: draw } = await import('@testing-library/react/pure')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { ListView } = await import('../../../../dashboard/src/components/list-view')
  const daemon = fakeDaemon({ '/memory/list/memories': { body: { rows, total, page: 1, pageSize: 50, sort: 'age', dir: 'desc' } } })
  globalThis.fetch = daemon.fetch as typeof fetch
  const changes: Record<string, unknown>[] = []
  const options: unknown[] = []
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const screen = draw(
    <QueryClientProvider client={client}>
      <ListView<Row>
        noun="memories"
        endpoint="/memory/list/memories"
        search={search}
        onSearch={(next, how) => {
          changes.push(next as Record<string, unknown>)
          if (how !== undefined) options.push(how)
        }}
        columns={[{ id: 'title', header: 'Memory', sort: 'title', cell: (row) => row.title }, { id: 'age', header: 'Saved', sort: 'age', cell: () => 'today' }]}
        rowId={(row) => row.id}
        defaultSort="age"
        defaultDir="desc"
        empty="No memories yet."
        panel={(id) => ({ title: `Memory ${id}`, body: <p>detail of {id}</p> })}
      />
    </QueryClientProvider>,
  )
  return { screen, changes, options, daemon }
}

test('rows come from the daemon page by page, with a count a person can read', async () => {
  const { screen, daemon } = await render({}, [{ id: 1, title: 'Bun is pinned' }, { id: 2, title: 'CI reads it' }], 120)
  expect(await screen.findByText('Bun is pinned')).toBeDefined()
  expect(screen.getByText('1 to 50 of 120 memories')).toBeDefined()
  expect(daemon.calls.map((call) => call.path)).toEqual(['/memory/list/memories'])
})

test('a stored title with markup stays text: no element is made from it', async () => {
  const { screen } = await render({}, [{ id: 1, title: '<img src=x onerror="alert(1)">' }])
  expect(await screen.findByText('<img src=x onerror="alert(1)">')).toBeDefined()
  expect(document.querySelectorAll('img').length).toBe(0)
})

test('a header sorts on the daemon and starts again at page 1; a second press flips the direction', async () => {
  const { screen, changes } = await render({ page: 3 }, [{ id: 1, title: 'one' }])
  await screen.findByText('one')
  screen.getByRole('button', { name: 'Memory' }).click()
  expect(changes.at(-1)).toEqual({ sort: 'title', dir: 'asc' })
  const sorted = await render({ sort: 'title', dir: 'asc' }, [{ id: 1, title: 'two' }])
  await sorted.screen.findAllByText('two')
  sorted.screen.getAllByRole('button', { name: /Memory/ }).at(-1)!.click()
  expect(sorted.changes.at(-1)).toEqual({ sort: 'title', dir: 'desc' })
})

test('choosing a row opens its panel through the URL; the open row shows its detail', async () => {
  const { screen, changes } = await render({}, [{ id: 7, title: 'seven' }])
  ;(await screen.findByRole('button', { name: 'seven' })).click()
  expect(changes.at(-1)).toEqual({ open: 7 })
  const open = await render({ open: 7 }, [{ id: 7, title: 'seven' }])
  expect(await open.screen.findByText('detail of 7')).toBeDefined()
  expect(open.screen.getByRole('dialog', { name: 'Memory 7' })).toBeDefined()
})

test('an empty list says what happens next', async () => {
  const { screen } = await render({}, [], 0)
  expect(await screen.findByText('No memories yet.')).toBeDefined()
})

test('a link past the last page goes to the last page, in place of the entry Back would return to', async () => {
  const { screen, changes, options } = await render({ page: 9, q: 'bun' }, [], 120)
  const { waitFor } = await import('@testing-library/react/pure')
  await waitFor(() => expect(changes).toEqual([{ page: 3, q: 'bun' }]))
  expect(options).toEqual([{ replace: true }])
  screen.unmount()
  const one = await render({ page: 2 }, [], 50)
  await waitFor(() => expect(one.changes).toEqual([{}]))
  one.screen.unmount()
  // Nothing at all to show is the empty list, not a page too far.
  const none = await render({ page: 2 }, [], 0)
  await none.screen.findByText('No memories yet.')
  expect(none.changes).toEqual([])
})

test('closing the panel gives the keyboard back to the row that was open, and the list leaves room beside it', async () => {
  const { fireEvent, render: draw, waitFor } = await import('@testing-library/react/pure')
  const { useState } = await import('react')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { ListView } = await import('../../../../dashboard/src/components/list-view')
  globalThis.fetch = fakeDaemon({ '/memory/list/memories': { body: { rows: [{ id: 1, title: 'one' }, { id: 2, title: 'two' }], total: 2, page: 1, pageSize: 50, sort: 'age', dir: 'desc' } } }).fetch as typeof fetch
  function Page() {
    const [search, setSearch] = useState<Record<string, unknown>>({})
    return (
      <main id="main" tabIndex={-1}>
        <ListView<Row> noun="memories" endpoint="/memory/list/memories" search={search} onSearch={(next) => setSearch(next as Record<string, unknown>)} columns={[{ id: 'title', header: 'Memory', cell: (row) => row.title }]} rowId={(row) => row.id} defaultSort="age" defaultDir="desc" empty="" panel={(id) => ({ title: `Memory ${id}`, body: <p>detail of {id}</p> })} />
      </main>
    )
  }
  const screen = draw(<QueryClientProvider client={new QueryClient()}><Page /></QueryClientProvider>)
  const row = (name: string): HTMLElement => screen.getByRole('button', { name })
  const focused = (): string => document.activeElement?.textContent ?? ''
  const list = (): string => screen.getByRole('table').closest('[data-list]')?.className ?? ''
  await screen.findByText('one')
  expect(list()).not.toContain('max-sm:invisible')
  row('one').focus()
  fireEvent.click(row('one'))
  await screen.findByText('detail of 1')
  // On a narrow screen the panel covers the list, so the keyboard must not walk through it.
  expect(list()).toContain('max-sm:invisible')
  // The list stays usable: another row opened from it is the one to come back to.
  fireEvent.click(row('two'))
  await screen.findByText('detail of 2')
  screen.getByRole('button', { name: 'Close' }).focus()
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  await waitFor(() => expect(focused()).toBe('two'))
  expect(list()).not.toContain('max-sm:invisible')
})

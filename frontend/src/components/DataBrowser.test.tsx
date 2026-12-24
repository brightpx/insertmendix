import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DataBrowser } from './DataBrowser'

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response
}

const columns = [
  { name: 'id', dataType: 'bigint', nullable: false, primaryKey: true },
  { name: 'name', dataType: 'nvarchar', nullable: true, primaryKey: false },
]

const entities = [
  { entityName: 'MyModule.Customer', tableName: 'customer', specialization: false },
]

describe('DataBrowser', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('edits by clicking a cell, commits all changes and confirms a delete', async () => {
    let name = 'Ada'
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url)
      const body = init?.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>)
      if (path === '/api/console/rows') {
        return jsonResponse({
          entity: 'MyModule.Customer',
          table: 'customer',
          columns,
          primaryKeys: ['id'],
          page: 1,
          pageSize: 25,
          total: 1,
          rows: [{ id: '1', name }],
        })
      }
      if (path === '/api/console/commit') {
        const updates = body.updates as { changes: { name?: string } }[]
        name = updates[0]?.changes.name ?? name
        return jsonResponse({ updated: 1, cells: 1 })
      }
      if (path === '/api/console/row/delete') return jsonResponse({ deleted: 1 })
      return jsonResponse({ error: `unexpected ${path}` }, 500)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(
      <DataBrowser
        entity="MyModule.Customer"
        entities={entities}
        onSelectEntity={vi.fn()}
        databaseName="mendix"
      />,
    )

    expect(await screen.findByText('Ada')).toBeInTheDocument()
    expect(screen.getByText(/Showing 1 of 1 rows/)).toBeInTheDocument()
    // Leading row numbers and the fixed footer stay visible while scrolling.
    expect(screen.getByRole('columnheader', { name: '#' })).toBeInTheDocument()
    expect(document.querySelector('tbody td.row-number')?.textContent).toBe('1')
    expect(document.querySelector('.data-footer')?.textContent).toContain(
      'MyModule.Customer · table customer · Showing 1 of 1 rows',
    )

    // Clicking the cell turns it into an input; the edit is staged, not saved yet.
    fireEvent.click(screen.getByText('Ada'))
    const input = screen.getByLabelText('name row 1')
    expect(input).toHaveValue('Ada')
    fireEvent.change(input, { target: { value: 'Ada2' } })
    expect(screen.getByText(/1 unsaved cell change/)).toBeInTheDocument()
    expect(name).toBe('Ada')

    fireEvent.click(screen.getByRole('button', { name: 'Commit changes' }))

    expect(
      await screen.findByText('Committed 1 cell change across 1 row.'),
    ).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('Ada2')).toBeInTheDocument())
    const commitCall = fetchMock.mock.calls.find(([url]) => String(url) === '/api/console/commit')
    expect(JSON.parse(String((commitCall![1] as RequestInit).body))).toEqual({
      entity: 'MyModule.Customer',
      updates: [{ key: { id: '1' }, changes: { name: 'Ada2' } }],
    })

    // Clicking another cell and changing it, then Discard changes, reverts it.
    fireEvent.click(screen.getByText('Ada2'))
    fireEvent.change(screen.getByLabelText('name row 1'), { target: { value: 'Temp' } })
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
    expect(screen.getByText('Ada2')).toBeInTheDocument()
    expect(screen.queryByText('Temp')).not.toBeInTheDocument()

    // No Actions column: select the row itself, then use the top Delete button.
    // (Earlier cell clicks already selected this row, so Delete is enabled.)
    expect(screen.queryByRole('columnheader', { name: 'Actions' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('Ada2').closest('tr')!)
    expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }))
    await waitFor(() => {
      const deleteCall = fetchMock.mock.calls.find(
        ([url]) => String(url) === '/api/console/row/delete',
      )
      expect(deleteCall).toBeDefined()
    })
  })

  it('inserts a new row from the new-row inputs', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      const path = String(url)
      if (path === '/api/console/rows') {
        return jsonResponse({
          entity: 'MyModule.Customer',
          table: 'customer',
          columns,
          primaryKeys: ['id'],
          page: 1,
          pageSize: 25,
          total: 0,
          rows: [],
        })
      }
      if (path === '/api/console/row/insert') return jsonResponse({ inserted: 1 })
      return jsonResponse({ error: `unexpected ${path}` }, 500)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(
      <DataBrowser
        entity="MyModule.Customer"
        entities={entities}
        onSelectEntity={vi.fn()}
        databaseName="mendix"
      />,
    )

    expect(await screen.findByText('No rows found.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Add row' }))
    fireEvent.change(screen.getByLabelText('id new row'), { target: { value: '9' } })
    fireEvent.change(screen.getByLabelText('name new row'), { target: { value: 'New' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      const insertCall = fetchMock.mock.calls.find(
        ([url]) => String(url) === '/api/console/row/insert',
      )
      expect(insertCall).toBeDefined()
      expect(JSON.parse(String((insertCall![1] as RequestInit).body))).toEqual({
        entity: 'MyModule.Customer',
        values: { id: '9', name: 'New' },
      })
    })
  })

  it('exports every filtered row to CSV across pages with download progress', async () => {
    const allRows = Array.from({ length: 250 }, (_, index) => ({
      id: String(index + 1),
      name: `r${index}`,
    }))
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) !== '/api/console/rows') {
        return jsonResponse({ error: `unexpected ${String(url)}` }, 500)
      }
      const body = JSON.parse(String(init?.body)) as { page: number; pageSize: number }
      const start = (body.page - 1) * body.pageSize
      return jsonResponse({
        entity: 'MyModule.Customer',
        table: 'customer',
        columns,
        primaryKeys: ['id'],
        page: body.page,
        pageSize: body.pageSize,
        total: allRows.length,
        rows: allRows.slice(start, start + body.pageSize),
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    let downloaded: { blob: Blob; filename: string } | undefined
    vi.stubGlobal(
      'URL',
      Object.assign(URL, {
        createObjectURL: (blob: Blob) => {
          downloaded = { blob, filename: '' }
          return 'blob:mock'
        },
        revokeObjectURL: () => undefined,
      }),
    )
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      if (downloaded !== undefined) downloaded.filename = this.download
    })

    render(
      <DataBrowser
        entity="MyModule.Customer"
        entities={entities}
        onSelectEntity={vi.fn()}
        databaseName="mendix"
      />,
    )

    expect(await screen.findByText('r0')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Export Excel' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }))

    expect(await screen.findByText(/Exported 250 rows to customer-.*\.csv\./)).toBeInTheDocument()
    expect(downloaded?.filename).toMatch(/^customer-.*\.csv$/)
    const csv = await downloaded!.blob.text()
    expect(csv).toContain('id,name')
    expect(csv).toContain('1,r0')
    expect(csv).toContain('250,r249')

    const exportPages = fetchMock.mock.calls
      .filter(([url]) => String(url) === '/api/console/rows')
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { page: number; pageSize: number })
      .filter((body) => body.pageSize === 200)
    expect(exportPages.map((body) => body.page)).toEqual([1, 2])
  })

  it('shows a console SELECT result in the browse grid until Back to browse', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (String(url) === '/api/console/rows') {
        return jsonResponse({
          entity: 'MyModule.Customer',
          table: 'customer',
          columns,
          primaryKeys: ['id'],
          page: 1,
          pageSize: 25,
          total: 1,
          rows: [{ id: '1', name: 'BrowseName' }],
        })
      }
      return jsonResponse({ error: `unexpected ${String(url)}` }, 500)
    })
    vi.stubGlobal('fetch', fetchMock)
    const onClearQueryResult = vi.fn()

    render(
      <DataBrowser
        entity="MyModule.Customer"
        entities={entities}
        onSelectEntity={vi.fn()}
        databaseName="mendix"
        queryResult={{
          kind: 'select',
          columns: ['id', 'name'],
          rows: [
            ['7', 'QueryName'],
            ['8', null],
          ],
          rowCount: 2,
          truncated: false,
          durationMs: 9,
        }}
        onClearQueryResult={onClearQueryResult}
      />,
    )

    expect(await screen.findByText('QueryName')).toBeInTheDocument()
    expect(screen.getByText('NULL')).toBeInTheDocument()
    expect(screen.queryByText('BrowseName')).not.toBeInTheDocument()
    expect(screen.getByText(/Query result · 2 rows · 9 ms/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Download CSV' })).toBeInTheDocument()
    // The table picker (red-boxed in the bug report) is gone in query mode.
    expect(screen.queryByLabelText('Table')).not.toBeInTheDocument()
    // Browse-only actions are unavailable while a query result is shown.
    expect(screen.getByRole('button', { name: 'Add row' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Commit changes' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Back to browse' }))
    expect(onClearQueryResult).toHaveBeenCalledTimes(1)
  })

  it('edits a query result against the queried table and commits to that entity', async () => {
    let committedName = 'QueryName'
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url)
      const body =
        init?.body === undefined
          ? {}
          : (JSON.parse(String(init.body)) as Record<string, unknown>)
      if (path === '/api/console/table') {
        return jsonResponse({
          entity: 'MyModule.Customer',
          table: 'customer',
          columns,
          primaryKeys: ['id'],
        })
      }
      if (path === '/api/console/rows') {
        return jsonResponse({
          entity: 'MyModule.Customer',
          table: 'customer',
          columns,
          primaryKeys: ['id'],
          page: 1,
          pageSize: 20,
          total: 1,
          rows: [{ id: '1', name: 'BrowseName' }],
        })
      }
      if (path === '/api/console/commit') {
        const updates = body.updates as { changes: { name?: string } }[]
        committedName = updates[0]?.changes.name ?? committedName
        return jsonResponse({ updated: 1, cells: 1 })
      }
      return jsonResponse({ error: `unexpected ${path}` }, 500)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(
      <DataBrowser
        entity="MyModule.Customer"
        entities={entities}
        onSelectEntity={vi.fn()}
        databaseName="mendix"
        queryResult={{
          kind: 'select',
          entity: 'MyModule.Customer',
          table: 'customer',
          columns: ['id', 'name'],
          rows: [['7', 'QueryName']],
          rowCount: 1,
          truncated: false,
          durationMs: 9,
        }}
      />,
    )

    // Wait until the queried table's metadata landed (the row remounts then).
    await waitFor(() =>
      expect(screen.getByText('QueryName').closest('td')).toHaveClass('is-editable'),
    )
    expect(screen.getByText('QueryName')).toBeInTheDocument()
    expect(screen.queryByLabelText('Table')).not.toBeInTheDocument()
    expect(
      screen.getAllByText(/MyModule\.Customer · table customer/).length,
    ).toBeGreaterThanOrEqual(1)
    expect(document.querySelector('tbody td.row-number')?.textContent).toBe('1')
    expect(document.querySelector('.data-footer')?.textContent).toContain(
      'Query result · MyModule.Customer · table customer · Showing 1 of 1 rows',
    )

    fireEvent.click(screen.getByText('QueryName'))
    const input = screen.getByLabelText('name row 1')
    fireEvent.change(input, { target: { value: 'QueryName2' } })
    expect(screen.getByText(/1 unsaved cell change/)).toBeInTheDocument()
    expect(committedName).toBe('QueryName')

    fireEvent.click(screen.getByRole('button', { name: 'Commit changes' }))
    expect(
      await screen.findByText('Committed 1 cell change across 1 row.'),
    ).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('QueryName2')).toBeInTheDocument())
    const commitCall = fetchMock.mock.calls.find(([url]) => String(url) === '/api/console/commit')
    expect(JSON.parse(String((commitCall![1] as RequestInit).body))).toEqual({
      entity: 'MyModule.Customer',
      updates: [{ key: { id: '7' }, changes: { name: 'QueryName2' } }],
    })
  })

  it('loads 10 rows first (default) and appends the next batch when the sentinel is seen', async () => {
    const allRows = Array.from({ length: 45 }, (_, index) => ({
      id: String(index + 1),
      name: `r${index}`,
    }))
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) !== '/api/console/rows') {
        return jsonResponse({ error: `unexpected ${String(url)}` }, 500)
      }
      const body = JSON.parse(String(init?.body)) as { page: number; pageSize: number }
      const start = (body.page - 1) * body.pageSize
      return jsonResponse({
        entity: 'MyModule.Customer',
        table: 'customer',
        columns,
        primaryKeys: ['id'],
        page: body.page,
        pageSize: body.pageSize,
        total: allRows.length,
        rows: allRows.slice(start, start + body.pageSize),
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    let trigger: (() => void) | undefined
    class MockIntersectionObserver {
      private callback: IntersectionObserverCallback
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback
      }
      observe() {
        trigger = () =>
          this.callback(
            [{ isIntersecting: true } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          )
      }
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver)

    render(
      <DataBrowser
        entity="MyModule.Customer"
        entities={entities}
        onSelectEntity={vi.fn()}
        databaseName="mendix"
      />,
    )

    expect(screen.getByLabelText('Rows per page')).toHaveValue(10)
    expect(await screen.findByText('r9')).toBeInTheDocument()
    expect(screen.queryByText('r10')).not.toBeInTheDocument()
    expect(screen.getByText(/Showing 10 of 45 rows/)).toBeInTheDocument()
    const firstBody = JSON.parse(
      String((fetchMock.mock.calls[0]![1] as RequestInit).body),
    ) as { page: number; pageSize: number }
    expect(firstBody).toEqual(expect.objectContaining({ page: 1, pageSize: 10 }))

    trigger?.()
    expect(await screen.findByText('r19')).toBeInTheDocument()
    expect(screen.queryByText('r20')).not.toBeInTheDocument()
    expect(screen.getByText(/Showing 20 of 45 rows/)).toBeInTheDocument()

    trigger?.()
    expect(await screen.findByText('r29')).toBeInTheDocument()
    expect(screen.getByText(/Showing 30 of 45 rows/)).toBeInTheDocument()

    // Typing a different rows-per-page restarts from the first batch of that size.
    fireEvent.change(screen.getByLabelText('Rows per page'), { target: { value: '5' } })
    expect(await screen.findByText(/Showing 5 of 45 rows/)).toBeInTheDocument()
    expect(screen.getByText('r4')).toBeInTheDocument()
    expect(screen.queryByText('r5')).not.toBeInTheDocument()
  })

  it('edits a table without a primary key by whole-row match (no read-only mode)', async () => {
    const noPkColumns = [
      { name: 'id', dataType: 'bigint', nullable: true, primaryKey: false },
      { name: 'name', dataType: 'nvarchar', nullable: true, primaryKey: false },
    ]
    let name = 'Ada'
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url)
      const body =
        init?.body === undefined
          ? {}
          : (JSON.parse(String(init.body)) as Record<string, unknown>)
      if (path === '/api/console/rows') {
        return jsonResponse({
          entity: 'MyModule.Customer',
          table: 'customer',
          columns: noPkColumns,
          primaryKeys: [],
          page: 1,
          pageSize: 10,
          total: 1,
          rows: [{ id: '1', name }],
        })
      }
      if (path === '/api/console/commit') {
        const updates = body.updates as { changes: { name?: string } }[]
        name = updates[0]?.changes.name ?? name
        return jsonResponse({ updated: 1, cells: 1 })
      }
      return jsonResponse({ error: `unexpected ${path}` }, 500)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(
      <DataBrowser
        entity="MyModule.Customer"
        entities={entities}
        onSelectEntity={vi.fn()}
        databaseName="mendix"
      />,
    )

    expect(await screen.findByText('Ada')).toBeInTheDocument()
    expect(screen.queryByText(/no primary key/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('Ada'))
    fireEvent.change(screen.getByLabelText('name row 1'), { target: { value: 'Ada2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Commit changes' }))

    await waitFor(() => expect(screen.getByText('Ada2')).toBeInTheDocument())
    const commitCall = fetchMock.mock.calls.find(([url]) => String(url) === '/api/console/commit')
    expect(JSON.parse(String((commitCall![1] as RequestInit).body))).toEqual({
      entity: 'MyModule.Customer',
      updates: [{ key: { id: '1', name: 'Ada' }, changes: { name: 'Ada2' } }],
    })
  })

  it('edits a query result that does not include the PK column, by whole-row match', async () => {
    let committedName = 'QueryName'
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url)
      const body =
        init?.body === undefined
          ? {}
          : (JSON.parse(String(init.body)) as Record<string, unknown>)
      if (path === '/api/console/table') {
        return jsonResponse({
          entity: 'MyModule.Customer',
          table: 'customer',
          columns,
          primaryKeys: ['id'],
        })
      }
      if (path === '/api/console/rows') {
        return jsonResponse({
          entity: 'MyModule.Customer',
          table: 'customer',
          columns,
          primaryKeys: ['id'],
          page: 1,
          pageSize: 10,
          total: 1,
          rows: [{ id: '1', name: 'BrowseName' }],
        })
      }
      if (path === '/api/console/commit') {
        const updates = body.updates as { changes: { name?: string } }[]
        committedName = updates[0]?.changes.name ?? committedName
        return jsonResponse({ updated: 1, cells: 1 })
      }
      return jsonResponse({ error: `unexpected ${path}` }, 500)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(
      <DataBrowser
        entity="MyModule.Customer"
        entities={entities}
        onSelectEntity={vi.fn()}
        databaseName="mendix"
        queryResult={{
          kind: 'select',
          entity: 'MyModule.Customer',
          table: 'customer',
          columns: ['name'],
          rows: [['QueryName']],
          rowCount: 1,
          truncated: false,
          durationMs: 9,
        }}
      />,
    )

    await waitFor(() =>
      expect(screen.getByText('QueryName').closest('td')).toHaveClass('is-editable'),
    )
    fireEvent.click(screen.getByText('QueryName'))
    fireEvent.change(screen.getByLabelText('name row 1'), {
      target: { value: 'QueryName2' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Commit changes' }))

    expect(await screen.findByText('QueryName2')).toBeInTheDocument()
    const commitCall = fetchMock.mock.calls.find(([url]) => String(url) === '/api/console/commit')
    expect(JSON.parse(String((commitCall![1] as RequestInit).body))).toEqual({
      entity: 'MyModule.Customer',
      updates: [{ key: { name: 'QueryName' }, changes: { name: 'QueryName2' } }],
    })
  })
})

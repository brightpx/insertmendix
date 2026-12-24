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

const tableMeta = {
  entity: 'MyModule.Customer',
  table: 'customer',
  columns,
  primaryKeys: ['id'],
}

describe('DataBrowser', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('shows only the placeholder before any SQL Console query runs (single mode)', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: 'unexpected fetch' }, 500)),
    )
    render(<DataBrowser databaseName="mendix" />)

    expect(screen.getByText(/No result yet/)).toBeInTheDocument()
    expect(screen.queryByLabelText('Table')).not.toBeInTheDocument()
    expect(screen.queryByRole('columnheader', { name: 'Actions' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Add row' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Commit changes' })).toBeDisabled()
  })

  it('edits a query result by clicking a cell, commits, discards, and deletes the selected row', async () => {
    let name = 'Ada'
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url)
      const body =
        init?.body === undefined
          ? {}
          : (JSON.parse(String(init.body)) as Record<string, unknown>)
      if (path === '/api/console/table') return jsonResponse(tableMeta)
      if (path === '/api/console/rows') {
        return jsonResponse({
          ...tableMeta,
          page: 1,
          pageSize: 10,
          total: 1,
          rows: [{ id: '1', name: 'BrowseName' }],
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
        databaseName="mendix"
        queryResult={{
          kind: 'select',
          entity: 'MyModule.Customer',
          table: 'customer',
          columns: ['id', 'name'],
          rows: [['1', 'Ada']],
          rowCount: 1,
          truncated: false,
          durationMs: 9,
        }}
      />,
    )

    await waitFor(() =>
      expect(screen.getByText('Ada').closest('td')).toHaveClass('is-editable'),
    )
    expect(screen.getByText('Ada')).toBeInTheDocument()
    expect(screen.queryByText('BrowseName')).not.toBeInTheDocument()

    // Clicking the cell turns it into an input; the edit is staged, not saved yet.
    fireEvent.doubleClick(screen.getByText('Ada'))
    const input = await screen.findByLabelText('name row 1')
    expect(input).toHaveValue('Ada')
    fireEvent.change(input, { target: { value: 'Ada2' } })
    expect(screen.getByText(/1 unsaved cell change/)).toBeInTheDocument()
    expect(name).toBe('Ada')

    fireEvent.click(screen.getByRole('button', { name: 'Commit changes' }))
    expect(await screen.findByText('Committed 1 cell change across 1 row.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('Ada2')).toBeInTheDocument())
    const commitCall = fetchMock.mock.calls.find(([url]) => String(url) === '/api/console/commit')
    expect(JSON.parse(String((commitCall![1] as RequestInit).body))).toEqual({
      entity: 'MyModule.Customer',
      updates: [{ key: { id: '1' }, changes: { name: 'Ada2' } }],
    })

    // Discard reverts a further staged edit.
    fireEvent.doubleClick(screen.getByText('Ada2'))
    fireEvent.change(await screen.findByLabelText('name row 1'), { target: { value: 'Temp' } })
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
    expect(screen.getByText('Ada2')).toBeInTheDocument()
    expect(screen.queryByText('Temp')).not.toBeInTheDocument()

    // No Actions column: select the row itself, then use the top Delete button.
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
      expect(JSON.parse(String((deleteCall![1] as RequestInit).body))).toEqual({
        entity: 'MyModule.Customer',
        key: { id: '1' },
      })
    })
    await waitFor(() => expect(screen.queryByText('Ada2')).not.toBeInTheDocument())
  })

  it('expands to full screen and exits with the button or Escape', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: 'unexpected fetch' }, 500)),
    )
    const { container } = render(
      <DataBrowser
        databaseName="mendix"
        queryResult={{
          kind: 'select',
          columns: ['id'],
          rows: [['1']],
          rowCount: 1,
          truncated: false,
          durationMs: 1,
        }}
      />,
    )
    const section = () => document.querySelector('section.data-browser')!
    expect(container.contains(section())).toBe(true)
    expect(section()).not.toHaveClass('is-fullscreen')

    fireEvent.click(screen.getByRole('button', { name: 'Full screen' }))
    // Portaled to document.body so the page's stacking context cannot trap it
    // below the app header.
    expect(section()).toHaveClass('is-fullscreen')
    expect(container.contains(section())).toBe(false)
    expect(section().parentElement).toBe(document.body)
    expect(screen.getByRole('button', { name: 'Exit full screen' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(section()).not.toHaveClass('is-fullscreen'))
    expect(container.contains(section())).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Full screen' }))
    expect(section()).toHaveClass('is-fullscreen')
    expect(section().parentElement).toBe(document.body)
    fireEvent.click(screen.getByRole('button', { name: 'Exit full screen' }))
    expect(section()).not.toHaveClass('is-fullscreen')
    expect(container.contains(section())).toBe(true)
  })

  it('shows an unresolved SELECT result with CSV/Excel export and no browse mode', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: 'unexpected fetch' }, 500)),
    )

    render(
      <DataBrowser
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
      />,
    )

    expect(await screen.findByText('QueryName')).toBeInTheDocument()
    expect(screen.getByText('NULL')).toBeInTheDocument()
    expect(screen.getByText(/Query result · 2 rows · 9 ms/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Export Excel' })).toBeEnabled()
    expect(screen.queryByLabelText('Table')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Back to browse' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Commit changes' })).toBeDisabled()
  })

  it('exports the query result to CSV and Excel with SheetJS', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: 'unexpected fetch' }, 500)),
    )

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
      />,
    )
    expect(await screen.findByText('QueryName')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }))
    expect(
      await screen.findByText(/Exported 2 rows to query-result-.*\.csv\./),
    ).toBeInTheDocument()
    expect(downloaded?.filename).toMatch(/^query-result-.*\.csv$/)
    const csv = await downloaded!.blob.text()
    expect(csv).toContain('id,name')
    expect(csv).toContain('7,QueryName')
    expect(csv).toContain('8,')

    fireEvent.click(screen.getByRole('button', { name: 'Export Excel' }))
    expect(
      await screen.findByText(/Exported 2 rows to query-result-.*\.xlsx\./),
    ).toBeInTheDocument()
    expect(downloaded?.filename).toMatch(/^query-result-.*\.xlsx$/)
    expect(downloaded!.blob.type).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    )
    expect(downloaded!.blob.size).toBeGreaterThan(0)
  })

  it('exports every row of the result, fetching pages beyond the loaded rows', async () => {
    const loadedRows = Array.from({ length: 12 }, (_, index) => [
      String(index + 1),
      `r${index}`,
    ])
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/console/query') {
        const body = JSON.parse(String(init?.body)) as { offset?: number }
        expect(body.offset).toBe(12)
        return jsonResponse({
          kind: 'select',
          columns: ['id', 'name'],
          rows: [
            ['13', 'm'],
            ['14', 'n'],
          ],
          rowCount: 2,
          truncated: false,
          durationMs: 1,
        })
      }
      return jsonResponse({ error: `unexpected ${String(url)}` }, 500)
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
        databaseName="mendix"
        queryResult={{
          kind: 'select',
          columns: ['id', 'name'],
          rows: loadedRows,
          rowCount: 14,
          truncated: true,
          durationMs: 9,
          sql: 'SELECT id, name FROM t',
        }}
      />,
    )
    expect(await screen.findByText('r0')).toBeInTheDocument()
    // The second page has not been fetched for the grid yet.
    expect(screen.queryByText('m')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }))
    expect(
      await screen.findByText(/Exported 14 rows to query-result-.*\.csv\./),
    ).toBeInTheDocument()
    const csv = await downloaded!.blob.text()
    expect(csv).toContain('1,r0')
    expect(csv).toContain('12,r11')
    expect(csv).toContain('13,m')
    expect(csv).toContain('14,n')
  })

  it('edits a query result against the queried table and commits to that entity', async () => {
    let committedName = 'QueryName'
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url)
      const body =
        init?.body === undefined
          ? {}
          : (JSON.parse(String(init.body)) as Record<string, unknown>)
      if (path === '/api/console/table') return jsonResponse(tableMeta)
      if (path === '/api/console/rows') {
        return jsonResponse({
          ...tableMeta,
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
    expect(screen.getAllByText(/MyModule\.Customer · table customer/).length).toBeGreaterThanOrEqual(1)
    expect(document.querySelector('tbody td.row-number')?.textContent).toBe('1')
    expect(document.querySelector('.data-footer')?.textContent).toContain(
      'Query result · MyModule.Customer · table customer · Showing 1 of 1 rows',
    )

    fireEvent.doubleClick(screen.getByText('QueryName'))
    const input = await screen.findByLabelText('name row 1')
    fireEvent.change(input, { target: { value: 'QueryName2' } })
    expect(screen.getByText(/1 unsaved cell change/)).toBeInTheDocument()
    expect(committedName).toBe('QueryName')

    fireEvent.click(screen.getByRole('button', { name: 'Commit changes' }))
    expect(await screen.findByText('Committed 1 cell change across 1 row.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('QueryName2')).toBeInTheDocument())
    const commitCall = fetchMock.mock.calls.find(([url]) => String(url) === '/api/console/commit')
    expect(JSON.parse(String((commitCall![1] as RequestInit).body))).toEqual({
      entity: 'MyModule.Customer',
      updates: [{ key: { id: '7' }, changes: { name: 'QueryName2' } }],
    })
  })

  it('reveals 10 rows first (default) and more per batch when the sentinel is seen', async () => {
    const allRows = Array.from({ length: 45 }, (_, index) => [
      String(index + 1),
      `r${index}`,
    ])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: 'unexpected fetch' }, 500)),
    )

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
        databaseName="mendix"
        queryResult={{
          kind: 'select',
          columns: ['id', 'name'],
          rows: allRows,
          rowCount: allRows.length,
          truncated: false,
          durationMs: 9,
        }}
      />,
    )

    expect(screen.getByLabelText('Rows per page')).toHaveValue(10)
    expect(await screen.findByText('r9')).toBeInTheDocument()
    expect(screen.queryByText('r10')).not.toBeInTheDocument()
    expect(screen.getByText(/Showing 10 of 45 rows/)).toBeInTheDocument()

    trigger?.()
    expect(await screen.findByText('r19')).toBeInTheDocument()
    expect(screen.queryByText('r20')).not.toBeInTheDocument()
    expect(screen.getByText(/Showing 20 of 45 rows/)).toBeInTheDocument()

    trigger?.()
    expect(await screen.findByText('r29')).toBeInTheDocument()
    expect(screen.getByText(/Showing 30 of 45 rows/)).toBeInTheDocument()

    // Typing a different rows-per-page reveals that many rows from the start.
    fireEvent.change(screen.getByLabelText('Rows per page'), { target: { value: '5' } })
    expect(screen.getByText(/Showing 5 of 45 rows/)).toBeInTheDocument()
    expect(screen.getByText('r4')).toBeInTheDocument()
    expect(screen.queryByText('r5')).not.toBeInTheDocument()
  })

  it('windows the rendered rows of a large revealed result', async () => {
    let trigger: (() => void) | undefined
    class MockIntersectionObserver {
      callback: IntersectionObserverCallback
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
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: 'unexpected fetch' }, 500)),
    )

    const allRows = Array.from({ length: 200 }, (_, index) => [
      String(index + 1),
      `r${index}`,
    ])
    render(
      <DataBrowser
        databaseName="mendix"
        queryResult={{
          kind: 'select',
          columns: ['id', 'name'],
          rows: allRows,
          rowCount: 200,
          truncated: false,
          durationMs: 9,
        }}
      />,
    )
    expect(await screen.findByText('r9')).toBeInTheDocument()

    // Reveal everything (200 rows) — only a window of rows stays mounted.
    for (let i = 0; i < 25; i += 1) trigger?.()
    expect(await screen.findByText(/Showing 200 of 200 rows/)).toBeInTheDocument()
    const mounted = document.querySelectorAll('.console-result tbody tr')
    expect(mounted.length).toBeLessThan(60)
    expect(screen.getByText('r0')).toBeInTheDocument()
    expect(screen.queryByText('r199')).not.toBeInTheDocument()

    // Scrolling moves the window to the rows around that scroll position.
    const frame = document.querySelector('.table-scroll-framed')!
    frame.scrollTop = 2600
    fireEvent.scroll(frame)
    expect(await screen.findByText('r110')).toBeInTheDocument()
    expect(screen.queryByText('r0')).not.toBeInTheDocument()
    // Row numbers stay absolute within the window (start 94 -> first row #95).
    expect(
      document.querySelector('.console-result tbody tr td.row-number')?.textContent,
    ).toBe('95')
  })

  it('loads later pages from the database and shows the true total beyond the loaded rows', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (String(url) === '/api/console/query') {
        return jsonResponse({
          kind: 'select',
          columns: ['id', 'name'],
          rows: [
            ['3', 'c'],
            ['4', 'd'],
          ],
          rowCount: 2,
          truncated: false,
          durationMs: 1,
        })
      }
      return jsonResponse({ error: `unexpected ${String(url)}` }, 500)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(
      <DataBrowser
        databaseName="mendix"
        queryResult={{
          kind: 'select',
          columns: ['id', 'name'],
          rows: [
            ['1', 'a'],
            ['2', 'b'],
          ],
          rowCount: 4,
          truncated: true,
          durationMs: 9,
          sql: 'SELECT id, name FROM t',
        }}
      />,
    )

    expect(screen.getByText(/Showing 2 of 4 rows/)).toBeInTheDocument()
    expect(await screen.findByText('c')).toBeInTheDocument()
    expect(screen.getByText(/Showing 4 of 4 rows/)).toBeInTheDocument()
    const pageCall = fetchMock.mock.calls.find(
      ([url]) => String(url) === '/api/console/query',
    )
    expect(JSON.parse(String((pageCall![1] as RequestInit).body))).toEqual({
      sql: 'SELECT id, name FROM t',
      offset: 2,
    })
  })

  it('edits a query result that does not include the PK column, by whole-row match', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url)
      const body =
        init?.body === undefined
          ? {}
          : (JSON.parse(String(init.body)) as Record<string, unknown>)
      if (path === '/api/console/table') return jsonResponse(tableMeta)
      if (path === '/api/console/rows') {
        return jsonResponse({
          ...tableMeta,
          page: 1,
          pageSize: 10,
          total: 1,
          rows: [{ id: '1', name: 'BrowseName' }],
        })
      }
      if (path === '/api/console/commit') {
        return jsonResponse({ updated: 1, cells: 1 })
      }
      void body
      return jsonResponse({ error: `unexpected ${path}` }, 500)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(
      <DataBrowser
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
    fireEvent.doubleClick(screen.getByText('QueryName'))
    fireEvent.change(await screen.findByLabelText('name row 1'), {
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

  it('adds a row to the queried table and re-runs the query to show it', async () => {
    const onResult = vi.fn()
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url)
      void init
      if (path === '/api/console/table') return jsonResponse(tableMeta)
      if (path === '/api/console/row/insert') return jsonResponse({ inserted: 1 })
      if (path === '/api/console/query') {
        return jsonResponse({
          kind: 'select',
          columns: ['id', 'name'],
          rows: [
            ['1', 'Ada'],
            ['9', 'New'],
          ],
          rowCount: 2,
          truncated: false,
          durationMs: 4,
        })
      }
      return jsonResponse({ error: `unexpected ${path}` }, 500)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(
      <DataBrowser
        databaseName="mendix"
        onResult={onResult}
        queryResult={{
          kind: 'select',
          entity: 'MyModule.Customer',
          table: 'customer',
          sql: 'SELECT * FROM customer',
          columns: ['id', 'name'],
          rows: [['1', 'Ada']],
          rowCount: 1,
          truncated: false,
          durationMs: 9,
        }}
      />,
    )

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Add row' })).toBeEnabled(),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Add row' }))
    fireEvent.change(screen.getByLabelText('id new row'), { target: { value: '9' } })
    fireEvent.change(screen.getByLabelText('name new row'), { target: { value: 'New' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(onResult).toHaveBeenCalledTimes(1))
    const insertCall = fetchMock.mock.calls.find(
      ([url]) => String(url) === '/api/console/row/insert',
    )
    expect(JSON.parse(String((insertCall![1] as RequestInit).body))).toEqual({
      entity: 'MyModule.Customer',
      values: { id: '9', name: 'New' },
    })
    expect(onResult.mock.calls[0]![0]).toEqual(
      expect.objectContaining({
        kind: 'select',
        sql: 'SELECT * FROM customer',
        entity: 'MyModule.Customer',
        rows: [
          ['1', 'Ada'],
          ['9', 'New'],
        ],
      }),
    )
  })

  it('shows a References popup for a reference cell on click, and edits on double-click', async () => {
    const fkColumns = [
      { name: 'id', dataType: 'bigint', nullable: false, primaryKey: true },
      { name: 'cc$customer_idtype', dataType: 'bigint', nullable: true, primaryKey: false },
    ]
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
          columns: fkColumns,
          primaryKeys: ['id'],
        })
      }
      if (path === '/api/console/query') {
        return jsonResponse({
          kind: 'select',
          columns: ['id', 'code', 'nameen'],
          rows: [['291889550848950540', '01', 'PERSONAL ID']],
          rowCount: 1,
          truncated: false,
          durationMs: 3,
        })
      }
      void body
      return jsonResponse({ error: `unexpected ${path}` }, 500)
    })
    vi.stubGlobal('fetch', fetchMock)

    const onResult = vi.fn()
    const onOpenQuery = vi.fn()
    render(
      <DataBrowser
        databaseName="mendix"
        dialect="sqlserver"
        onResult={onResult}
        onOpenQuery={onOpenQuery}
        entities={[
          { entityName: 'ParCC.IDType', tableName: 'parcc$idtype', specialization: false },
          { entityName: 'MyModule.Customer', tableName: 'customer', specialization: false },
        ]}
        associations={[
          {
            name: 'CC.Customer_IDType',
            storage: 1,
            table: 'customer',
            parentColumn: 'id',
            childColumn: 'cc$customer_idtype',
            column: 'cc$customer_idtype',
          },
        ]}
        queryResult={{
          kind: 'select',
          entity: 'MyModule.Customer',
          table: 'customer',
          columns: ['id', 'cc$customer_idtype'],
          rows: [['1', '291889550848950540']],
          rowCount: 1,
          truncated: false,
          durationMs: 9,
        }}
      />,
    )

    await waitFor(() =>
      expect(screen.getByText('291889550848950540').closest('td')).toHaveClass('is-editable'),
    )
    expect(screen.getByText('291889550848950540')).toBeInTheDocument()

    // Single click: References popup querying the referenced table, no editor.
    fireEvent.click(screen.getByText('291889550848950540'))
    expect(await screen.findByText(/parcc\$idtype/)).toBeInTheDocument()
    expect(await screen.findByText('PERSONAL ID')).toBeInTheDocument()
    expect(screen.queryByLabelText('cc$customer_idtype row 1')).not.toBeInTheDocument()
    const queryCall = fetchMock.mock.calls.find(
      ([url]) => String(url) === '/api/console/query',
    )
    expect(JSON.parse(String((queryCall![1] as RequestInit).body)).sql).toContain(
      'parcc$idtype',
    )

    // The popup can be dragged by its header and resized from the corner.
    const dialog = screen.getByRole('dialog', { name: 'References' })
    fireEvent.mouseDown(screen.getByText('References').closest('.ref-head')!, {
      clientX: 100,
      clientY: 100,
    })
    fireEvent.mouseMove(window, { clientX: 180, clientY: 160 })
    fireEvent.mouseUp(window)
    expect(dialog.getAttribute('style')).toContain('left: 80px')
    expect(dialog.getAttribute('style')).toContain('top: 60px')
    fireEvent.mouseDown(
      screen.getByRole('separator', { name: 'Resize references popup' }),
      { clientX: 300, clientY: 300 },
    )
    fireEvent.mouseMove(window, { clientX: 450, clientY: 380 })
    fireEvent.mouseUp(window)
    expect(dialog.getAttribute('style')).toContain('width: 320px')
    expect(dialog.getAttribute('style')).toContain('height: 220px')

    fireEvent.click(screen.getByRole('button', { name: 'Close references' }))
    await waitFor(() =>
      expect(screen.queryByText('PERSONAL ID')).not.toBeInTheDocument(),
    )

    // Double-click: straight into cell editing, popup closed.
    fireEvent.doubleClick(screen.getByText('291889550848950540'))
    await waitFor(() =>
      expect(screen.getByLabelText('cc$customer_idtype row 1')).toBeInTheDocument(),
    )
    expect(screen.queryByRole('dialog', { name: 'References' })).not.toBeInTheDocument()

    // Open: generated query goes to the SQL Console box and the referenced
    // table result is pushed (so Back can return to this result).
    fireEvent.keyDown(screen.getByLabelText('cc$customer_idtype row 1'), { key: 'Escape' })
    fireEvent.click(screen.getByText('291889550848950540'))
    expect(await screen.findByText('PERSONAL ID')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    await waitFor(() => expect(onOpenQuery).toHaveBeenCalledWith('SELECT * FROM [parcc$idtype]'))
    await waitFor(() => expect(onResult).toHaveBeenCalledTimes(1))
    expect(onResult.mock.calls[0]![0]).toEqual(
      expect.objectContaining({ entity: 'ParCC.IDType', table: 'parcc$idtype' }),
    )
    expect(onResult.mock.calls[0]![1]).toBe('push')
  })

  it('does not duplicate rows when a new result replaces one with fewer rows', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url)
      if (path === '/api/console/table') return jsonResponse(tableMeta)
      if (path === '/api/console/query') {
        const body = JSON.parse(String(init?.body)) as { offset?: number }
        return jsonResponse({
          kind: 'select',
          columns: ['id', 'name'],
          // A stale offset request would bring back a row already shown.
          rows: body.offset === 1 ? [['2', 'B']] : [['1', 'A'], ['2', 'B']],
          rowCount: 2,
          truncated: false,
          durationMs: 1,
        })
      }
      return jsonResponse({ error: `unexpected ${path}` }, 500)
    })
    vi.stubGlobal('fetch', fetchMock)

    const base = {
      kind: 'select' as const,
      entity: 'MyModule.Customer',
      table: 'customer',
      sql: 'SELECT id, name FROM customer',
      columns: ['id', 'name'],
    }
    const { rerender } = render(
      <DataBrowser
        databaseName="mendix"
        queryResult={{
          ...base,
          rows: [['1', 'First']],
          rowCount: 1,
          truncated: false,
          durationMs: 2,
        }}
      />,
    )
    await waitFor(() =>
      expect(screen.getByText('First').closest('td')).toHaveClass('is-editable'),
    )
    expect(screen.getByText('First')).toBeInTheDocument()

    // Re-running the query replaces the result: the previous result had 1
    // row, the new one has 2. No page should be fetched for the new result.
    rerender(
      <DataBrowser
        databaseName="mendix"
        queryResult={{
          ...base,
          rows: [
            ['1', 'A'],
            ['2', 'B'],
          ],
          rowCount: 2,
          truncated: false,
          durationMs: 2,
        }}
      />,
    )

    expect(await screen.findByText('A')).toBeInTheDocument()
    await waitFor(() => expect(screen.getAllByText('B')).toHaveLength(1))
    expect(screen.queryByText('First')).not.toBeInTheDocument()
    expect(
      fetchMock.mock.calls.some(([url]) => String(url) === '/api/console/query'),
    ).toBe(false)
    const rowNumbers = [
      ...document.querySelectorAll(
        '.data-browser .console-result tbody tr td:first-child',
      ),
    ].map((cell) => cell.textContent)
    expect(rowNumbers).toEqual(['1', '2'])
  })

  it('keeps the queried table metadata when the same query is re-run', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const path = String(url)
      if (path === '/api/console/table') return jsonResponse(tableMeta)
      return jsonResponse({ error: `unexpected ${path}` }, 500)
    })
    vi.stubGlobal('fetch', fetchMock)

    const base = {
      kind: 'select' as const,
      entity: 'MyModule.Customer',
      table: 'customer',
      sql: 'SELECT id, name FROM customer',
      columns: ['id', 'name'],
      rowCount: 1,
      truncated: false,
      durationMs: 2,
    }
    const { rerender } = render(
      <DataBrowser databaseName="mendix" queryResult={{ ...base, rows: [['1', 'A']] }} />,
    )
    await waitFor(() =>
      expect(screen.getAllByText(/table customer/).length).toBeGreaterThan(0),
    )

    rerender(
      <DataBrowser
        databaseName="mendix"
        queryResult={{ ...base, rows: [['1', 'A']], durationMs: 3 }}
      />,
    )
    // Still editable: the metadata was not dropped to null without reloading.
    await waitFor(() =>
      expect(screen.getByText('A').closest('td')).toHaveClass('is-editable'),
    )
    expect(screen.getAllByText(/table customer/).length).toBeGreaterThan(0)
  })

  it('renders a Back button only when a previous result exists', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: 'unexpected fetch' }, 500)),
    )
    const onBack = vi.fn()
    const { rerender } = render(
      <DataBrowser
        databaseName="mendix"
        queryResult={{
          kind: 'select',
          columns: ['id'],
          rows: [['1']],
          rowCount: 1,
          truncated: false,
          durationMs: 1,
        }}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument()

    rerender(
      <DataBrowser
        databaseName="mendix"
        canGoBack
        onBack={onBack}
        queryResult={{
          kind: 'select',
          columns: ['id'],
          rows: [['1']],
          rowCount: 1,
          truncated: false,
          durationMs: 1,
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(onBack).toHaveBeenCalledTimes(1)
  })
})

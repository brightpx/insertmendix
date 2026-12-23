import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttributeMeta, RowDraft } from '../types'
import { InsertPanel, type InsertPanelProps } from './InsertPanel'

/** A minimal fetch Response: the API client only reads ok, status and json(). */
function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response
}

/** Routes fetch calls by path fragment; an unmatched path fails the test loudly. */
function mockFetch(routes: Record<string, (body?: unknown) => unknown>) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url)
    for (const [fragment, handler] of Object.entries(routes)) {
      if (path.includes(fragment)) {
        const body = init?.body === undefined ? undefined : JSON.parse(String(init.body))
        return jsonResponse(handler(body))
      }
    }
    return jsonResponse({ error: `unexpected request: ${path}` }, 500)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const attributes: AttributeMeta[] = [
  { name: 'Name', column: 'name', type: 30, length: 50, autoNumber: false, sqlType: 'nvarchar' },
]

const rows: RowDraft[] = [{ key: 'row-1', values: { Name: 'Ada' } }]

function renderPanel(overrides: Partial<InsertPanelProps> = {}) {
  return render(
    <InsertPanel
      entity="MyModule.Customer"
      attributes={attributes}
      rows={rows}
      databaseName="mendix"
      {...overrides}
    />,
  )
}

describe('InsertPanel', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('renders the SQL preview for the rows', async () => {
    const fetchMock = mockFetch({
      '/api/sql/preview': () => ({
        sql: 'INSERT INTO [customer] ([name]) VALUES (@p1)',
        params: ['Ada'],
        ids: ['123'],
      }),
    })
    renderPanel()

    expect(
      await screen.findByText('INSERT INTO [customer] ([name]) VALUES (@p1)'),
    ).toBeInTheDocument()

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/sql/preview')
    expect(JSON.parse(String(init.body))).toEqual({
      entity: 'MyModule.Customer',
      rows: [{ Name: 'Ada' }],
    })
  })

  it('keeps Execute disabled until the typed database name matches', async () => {
    const fetchMock = mockFetch({
      '/api/sql/preview': () => ({ sql: 'INSERT INTO [customer] ...', params: [], ids: [] }),
      '/api/insert/queue/job-1': () => ({
        id: 'job-1',
        status: 'done',
        totalRows: 1,
        processedRows: 1,
        inserted: 1,
        ids: ['456'],
      }),
      '/api/insert/queue': () => ({ jobId: 'job-1', totalRows: 1 }),
    })
    renderPanel()
    await screen.findByText(/INSERT INTO \[customer\]/)

    fireEvent.change(screen.getByLabelText('System user id'), { target: { value: '95' } })
    const execute = screen.getByRole('button', { name: 'Execute' })
    expect(execute).toBeDisabled()

    fireEvent.change(screen.getByLabelText('Confirm database name'), {
      target: { value: 'mendix' },
    })
    expect(execute).toBeEnabled()

    fireEvent.click(execute)
    expect(await screen.findByText('Inserted 1 row.')).toBeInTheDocument()
    expect(screen.getByText(/456/)).toBeInTheDocument()

    const insertCall = fetchMock.mock.calls.find(([url]) => String(url) === '/api/insert/queue')
    expect(insertCall).toBeDefined()
    expect(JSON.parse(String((insertCall![1] as RequestInit).body))).toEqual({
      entity: 'MyModule.Customer',
      rows: [{ Name: 'Ada' }],
      systemUserId: '95',
      confirmDatabaseName: 'mendix',
    })
    expect(
      fetchMock.mock.calls.some(([url]) => String(url) === '/api/insert/queue/job-1'),
    ).toBe(true)
  })

  it('shows queued progress while an insert job runs', async () => {
    let polls = 0
    mockFetch({
      '/api/sql/preview': () => ({ sql: 'INSERT INTO [customer] ...', params: [], ids: [] }),
      '/api/insert/queue/job-1': () => {
        polls += 1
        return polls === 1
          ? { id: 'job-1', status: 'running', totalRows: 2, processedRows: 1 }
          : {
              id: 'job-1',
              status: 'done',
              totalRows: 2,
              processedRows: 2,
              inserted: 2,
              ids: ['1', '2'],
            }
      },
      '/api/insert/queue': () => ({ jobId: 'job-1', totalRows: 2 }),
    })
    renderPanel({
      rows: [
        { key: 'row-1', values: { Name: 'Ada' } },
        { key: 'row-2', values: { Name: 'Bob' } },
      ],
    })
    await screen.findByText(/INSERT INTO \[customer\]/)

    fireEvent.change(screen.getByLabelText('System user id'), { target: { value: '95' } })
    fireEvent.change(screen.getByLabelText('Confirm database name'), {
      target: { value: 'mendix' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Execute' }))

    expect(await screen.findByText(/Inserting: 1 \/ 2 rows/)).toBeInTheDocument()
    const progress = screen.getByRole('progressbar', { name: 'Insert progress' })
    expect(progress).toHaveAttribute('aria-valuenow', '1')
    expect(progress).toHaveAttribute('aria-valuemax', '2')
    expect(await screen.findByText('Inserted 2 rows.')).toBeInTheDocument()
  })

  it('previews only the first 50 rows when there are many', async () => {
    const fetchMock = mockFetch({
      '/api/sql/preview': () => ({ sql: 'INSERT INTO [customer] ...', params: [], ids: [] }),
    })
    const rows = Array.from({ length: 60 }, (_, index) => ({
      key: `row-${index}`,
      values: { Name: `Name ${index}` },
    }))
    renderPanel({ rows })

    await waitFor(() => {
      const previewCall = fetchMock.mock.calls.find(([url]) => String(url) === '/api/sql/preview')
      expect(previewCall).toBeDefined()
      const body = JSON.parse(String((previewCall![1] as RequestInit).body)) as {
        rows: unknown[]
      }
      expect(body.rows).toHaveLength(50)
    })
    expect(screen.getByText(/Preview shows the first 50 of 60 rows/)).toBeInTheDocument()
  })

  it('shows the server error when the insert is refused', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/api/sql/preview')) {
          return jsonResponse({ sql: 'INSERT INTO [customer] ...', params: [], ids: [] })
        }
        return jsonResponse(
          { error: 'confirmDatabaseName does not match the connected database' },
          409,
        )
      }),
    )
    renderPanel()
    await screen.findByText(/INSERT INTO \[customer\]/)

    fireEvent.change(screen.getByLabelText('System user id'), { target: { value: '95' } })
    fireEvent.change(screen.getByLabelText('Confirm database name'), {
      target: { value: 'mendix' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Execute' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'confirmDatabaseName does not match the connected database',
    )
  })

  it('stages the rows, shows the generated script and runs mxcli', async () => {
    const fetchMock = mockFetch({
      '/api/sql/preview': () => ({ sql: 'INSERT INTO [customer] ...', params: [], ids: [] }),
      '/api/stage/queue/stage-job': () => ({
        id: 'stage-job',
        status: 'done',
        total: 1,
        processed: 1,
        result: { table: 'staging_MyModule_Customer', rows: 1 },
      }),
      '/api/stage/queue': () => ({ jobId: 'stage-job', totalRows: 1 }),
      '/api/mxcli/script': () => ({ mdl: 'mdl 1;\nimport from source ...' }),
      '/api/mxcli/run': () => ({ exitCode: 0, output: 'Imported 1 row' }),
    })
    renderPanel()
    fireEvent.click(screen.getByRole('tab', { name: 'mxcli' }))

    // The staging form is the shared connection fields, under staging labels.
    fireEvent.change(screen.getByLabelText('Staging Database'), { target: { value: 'staging' } })
    fireEvent.change(screen.getByLabelText('Staging User'), { target: { value: 'sa' } })
    fireEvent.change(screen.getByLabelText('Staging Password'), { target: { value: 'secret' } })
    fireEvent.change(screen.getByLabelText('Project path (.mpr)'), {
      target: { value: 'D:/app/app.mpr' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Stage rows' }))
    expect(await screen.findByText(/Staged 1 row in staging_MyModule_Customer/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Show script' }))
    const script = await screen.findByLabelText('Generated MDL')
    expect(script).toHaveValue('mdl 1;\nimport from source ...')
    expect(script).toHaveAttribute('readonly')

    fireEvent.click(screen.getByRole('button', { name: 'Run mxcli' }))
    expect(await screen.findByText('Exit code: 0')).toBeInTheDocument()
    expect(screen.getByText('Imported 1 row')).toBeInTheDocument()

    const stageCall = fetchMock.mock.calls.find(([url]) => String(url) === '/api/stage/queue')
    expect(stageCall).toBeDefined()
    expect(JSON.parse(String((stageCall![1] as RequestInit).body))).toEqual({
      staging: {
        dialect: 'postgres',
        host: 'localhost',
        port: 5432,
        database: 'staging',
        user: 'sa',
        password: 'secret',
      },
      entity: 'MyModule.Customer',
      rows: [{ Name: 'Ada' }],
    })
  })

  it('hides the script and disables Run when an input changes after Show script', async () => {
    mockFetch({
      '/api/sql/preview': () => ({ sql: 'INSERT INTO [customer] ...', params: [], ids: [] }),
      '/api/mxcli/script': () => ({ mdl: 'mdl 1;\nimport from source ...' }),
    })
    renderPanel()
    fireEvent.click(screen.getByRole('tab', { name: 'mxcli' }))
    fireEvent.change(screen.getByLabelText('Project path (.mpr)'), {
      target: { value: 'D:/app/app.mpr' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Show script' }))
    expect(await screen.findByLabelText('Generated MDL')).toHaveValue('mdl 1;\nimport from source ...')
    expect(screen.getByRole('button', { name: 'Run mxcli' })).toBeEnabled()

    // The shown script belongs to the old request: the user must not be able
    // to review one script and run another.
    fireEvent.change(screen.getByLabelText('Project path (.mpr)'), {
      target: { value: 'D:/other/app.mpr' },
    })
    expect(screen.queryByLabelText('Generated MDL')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Run mxcli' })).toBeDisabled()

    // Regenerating for the new path makes it reviewable (and runnable) again.
    fireEvent.click(screen.getByRole('button', { name: 'Show script' }))
    expect(await screen.findByLabelText('Generated MDL')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Run mxcli' })).toBeEnabled()
  })

  it('switches between the Direct and mxcli tabs', () => {
    mockFetch({})
    renderPanel({ rows: [] })

    expect(screen.getByRole('tab', { name: 'Direct' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByText('Staging connection')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'mxcli' }))
    expect(screen.getByRole('tab', { name: 'mxcli' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Staging connection')).toBeInTheDocument()
    expect(screen.queryByLabelText('Confirm database name')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'Direct' }))
    expect(screen.getByLabelText('Confirm database name')).toBeInTheDocument()
  })

  it('shows a hint instead of the tabs when there is no entity', () => {
    mockFetch({})
    renderPanel({ attributes: [], rows: [] })

    expect(screen.getByText(/Select an entity/)).toBeInTheDocument()
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument()
  })
})

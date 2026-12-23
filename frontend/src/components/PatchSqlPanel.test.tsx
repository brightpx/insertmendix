import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PatchSqlPanel } from './PatchSqlPanel'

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

/** A .sql file as the file input hands it over. */
function sqlFile(text: string): File {
  return new File([text], 'data.sql', { type: 'text/plain' })
}

describe('PatchSqlPanel', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('Execute is disabled until the name matches', async () => {
    mockFetch({
      // Specific job paths first: they contain their queue paths as prefixes.
      '/api/sql/patch/run/queue/run-job': () => ({
        id: 'run-job',
        status: 'done',
        total: 2,
        processed: 2,
        result: { executed: 2 },
      }),
      '/api/sql/patch/run/queue': () => ({ jobId: 'run-job', totalRows: 2 }),
      '/api/sql/patch/queue/patch-job': () => ({
        id: 'patch-job',
        status: 'done',
        total: 1,
        processed: 1,
        result: {
          patchedSql: 'INSERT INTO [parent] ([id]) VALUES (222);',
          mapping: [{ entity: 'MyModule.Parent', oldId: '111', newId: '222' }],
          unparsed: 0,
        },
      }),
      '/api/sql/patch/queue': () => ({ jobId: 'patch-job', totalRows: 1 }),
    })
    render(<PatchSqlPanel databaseName="mendix" />)

    fireEvent.change(screen.getByLabelText('SQL file'), {
      target: { files: [sqlFile('INSERT INTO [parent] ([id]) VALUES (111);')] },
    })

    // The mapping and the corrected file appear once the patch answers.
    expect(await screen.findByText('111')).toBeInTheDocument()
    expect(screen.getByText('222')).toBeInTheDocument()
    expect(screen.getByText('INSERT INTO [parent] ([id]) VALUES (222);')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Download/ })).toBeInTheDocument()

    const execute = screen.getByRole('button', { name: 'Execute' })
    expect(execute).toBeDisabled()

    fireEvent.change(screen.getByLabelText('Confirm database name'), {
      target: { value: 'mendix' },
    })
    expect(execute).toBeEnabled()

    fireEvent.click(execute)
    expect(await screen.findByText('Executed 2 statements.')).toBeInTheDocument()
  })

  it('pages a long id mapping list and keeps the download link', async () => {
    const mapping = Array.from({ length: 120 }, (_, index) => ({
      entity: 'MyModule.Parent',
      oldId: `old-${index}`,
      newId: `new-${index}`,
    }))
    mockFetch({
      '/api/sql/patch/queue/patch-job': () => ({
        id: 'patch-job',
        status: 'done',
        total: 1,
        processed: 1,
        result: {
          patchedSql: 'INSERT INTO [parent] ([id]) VALUES (1);',
          mapping,
          unparsed: 0,
        },
      }),
      '/api/sql/patch/queue': () => ({ jobId: 'patch-job', totalRows: 1 }),
    })
    render(<PatchSqlPanel databaseName="mendix" />)

    fireEvent.change(screen.getByLabelText('SQL file'), {
      target: { files: [sqlFile('INSERT INTO [parent] ([id]) VALUES (1);')] },
    })

    expect(await screen.findByText('old-0')).toBeInTheDocument()
    expect(document.querySelectorAll('.patch-preview tbody tr')).toHaveLength(50)
    expect(screen.queryByText('old-50')).not.toBeInTheDocument()
    expect(screen.getByText(/Mappings 1–50 of 120/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Download/ })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByText('old-50')).toBeInTheDocument()
    expect(screen.queryByText('old-0')).not.toBeInTheDocument()
  })

  it('shows the server error when the file cannot be patched', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'Not connected' }, 409)))
    render(<PatchSqlPanel databaseName="mendix" />)

    fireEvent.change(screen.getByLabelText('SQL file'), {
      target: { files: [sqlFile('SELECT 1;')] },
    })

    expect(await screen.findByRole('alert')).toHaveTextContent('Not connected')
  })
})

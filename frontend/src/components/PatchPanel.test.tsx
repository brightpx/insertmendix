import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PatchPanel, type PatchPanelProps } from './PatchPanel'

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

function renderPanel(overrides: Partial<PatchPanelProps> = {}) {
  return render(<PatchPanel entity="MyModule.Customer" databaseName="mendix" {...overrides} />)
}

describe('PatchPanel', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('previews the invalid ids and only patches after the typed name matches', async () => {
    const fetchMock = mockFetch({
      '/api/patch/preview': () => ({
        checked: 3,
        invalid: [{ id: '111', problems: ['wrong-short-id'], newId: '222' }],
      }),
      '/api/patch/run/queue/patch-job': () => ({
        id: 'patch-job',
        status: 'done',
        total: 1,
        processed: 1,
        result: { patched: 1 },
      }),
      '/api/patch/run/queue': () => ({ jobId: 'patch-job', totalRows: 1 }),
    })
    renderPanel()

    fireEvent.click(screen.getByRole('button', { name: 'Patch table' }))

    expect(await screen.findByText('111')).toBeInTheDocument()
    expect(screen.getByText('wrong-short-id')).toBeInTheDocument()
    expect(screen.getByText('222')).toBeInTheDocument()
    expect(screen.getByText(/3 rows/)).toBeInTheDocument()
    // No permanent warning boxes: guidance only appears as an error.
    expect(screen.queryByText(/Stop the Mendix app/)).not.toBeInTheDocument()

    const execute = screen.getByRole('button', { name: 'Execute' })
    expect(execute).toBeDisabled()

    fireEvent.change(screen.getByLabelText('Confirm database name'), {
      target: { value: 'mendix' },
    })
    expect(execute).toBeEnabled()

    fireEvent.click(execute)
    expect(await screen.findByText('Patched 1 row.')).toBeInTheDocument()
    // The pre-patch preview is gone: it must not claim nothing was written.
    expect(screen.queryByText(/Nothing has been written yet/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Execute' })).not.toBeInTheDocument()

    const previewCall = fetchMock.mock.calls.find(([url]) => String(url) === '/api/patch/preview')
    expect(JSON.parse(String((previewCall![1] as RequestInit).body))).toEqual({
      entity: 'MyModule.Customer',
    })
    const runCall = fetchMock.mock.calls.find(([url]) => String(url) === '/api/patch/run/queue')
    expect(JSON.parse(String((runCall![1] as RequestInit).body))).toEqual({
      entity: 'MyModule.Customer',
      confirmDatabaseName: 'mendix',
    })
  })

  it('says so when every id is valid', async () => {
    mockFetch({ '/api/patch/preview': () => ({ checked: 5, invalid: [] }) })
    renderPanel()

    fireEvent.click(screen.getByRole('button', { name: 'Patch table' }))

    expect(await screen.findByText(/No invalid ids/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Execute' })).not.toBeInTheDocument()
  })

  it('marks a row the patch cannot repair automatically', async () => {
    mockFetch({
      '/api/patch/preview': () => ({
        checked: 1,
        invalid: [{ id: 'garbage', problems: ['undecodable'], newId: null }],
      }),
    })
    renderPanel()

    fireEvent.click(screen.getByRole('button', { name: 'Patch table' }))

    expect(await screen.findByText('garbage')).toBeInTheDocument()
    expect(screen.getByText('Cannot be repaired automatically')).toBeInTheDocument()
  })

  it('pages a long list of invalid ids instead of rendering all of them', async () => {
    const invalid = Array.from({ length: 120 }, (_, index) => ({
      id: `old-${index}`,
      problems: ['duplicate'],
      newId: `new-${index}`,
    }))
    mockFetch({ '/api/patch/preview': () => ({ checked: 120, invalid }) })
    renderPanel()

    fireEvent.click(screen.getByRole('button', { name: 'Patch table' }))
    expect(await screen.findByText('old-0')).toBeInTheDocument()
    expect(document.querySelectorAll('.patch-preview tbody tr')).toHaveLength(50)
    expect(screen.queryByText('old-50')).not.toBeInTheDocument()
    expect(screen.getByText(/Ids 1–50 of 120/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByText('old-50')).toBeInTheDocument()
    expect(screen.queryByText('old-0')).not.toBeInTheDocument()
    expect(document.querySelectorAll('.patch-preview tbody tr')).toHaveLength(50)
  })

  it('shows the server error when the patch is refused', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/api/patch/preview')) {
          return jsonResponse({
            checked: 1,
            invalid: [{ id: '111', problems: ['duplicate'], newId: '222' }],
          })
        }
        return jsonResponse(
          { error: 'confirmDatabaseName does not match the connected database' },
          409,
        )
      }),
    )
    renderPanel()

    fireEvent.click(screen.getByRole('button', { name: 'Patch table' }))
    await screen.findByText('111')
    fireEvent.change(screen.getByLabelText('Confirm database name'), {
      target: { value: 'mendix' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Execute' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'confirmDatabaseName does not match the connected database',
    )
  })

  it('drops the preview when another entity is selected', async () => {
    mockFetch({
      '/api/patch/preview': () => ({
        checked: 1,
        invalid: [{ id: '111', problems: ['duplicate'], newId: '222' }],
      }),
    })
    const { rerender } = renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Patch table' }))
    await screen.findByText('111')

    rerender(<PatchPanel entity="MyModule.Order" databaseName="mendix" />)

    expect(screen.queryByText('111')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Execute' })).not.toBeInTheDocument()
  })
})

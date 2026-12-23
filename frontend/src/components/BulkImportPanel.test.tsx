import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BulkImportPanel } from './BulkImportPanel'

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as Response
}

describe('BulkImportPanel', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('pages the preview rows and asks the backend for the next page', async () => {
    const allRows = Array.from({ length: 60 }, (_, index) => ({ Name: `r${index}` }))
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/bulk/preview') {
        const body = JSON.parse(String(init?.body)) as { offset: number; limit: number }
        return jsonResponse({
          entity: 'CC.Customer',
          table: 'cc$customer',
          rowCount: allRows.length,
          mappedColumns: ['Name'],
          ignoredColumns: [],
          skippedStatements: 0,
          sampleRows: allRows.slice(body.offset, body.offset + body.limit),
        })
      }
      return jsonResponse({ error: `unexpected request: ${String(url)}` })
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<BulkImportPanel entity="CC.Customer" databaseName="mxloan" />)
    fireEvent.change(screen.getByLabelText('SQL file'), {
      target: { files: [new File(["INSERT INTO [cc$customer] ([name]) VALUES ('x');"], 'data.sql')] },
    })

    expect(await screen.findByText('r0')).toBeInTheDocument()
    expect(screen.getByText(/Rows 1–25 of 60/)).toBeInTheDocument()
    expect(screen.queryByText('r25')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    expect(await screen.findByText('r25')).toBeInTheDocument()
    expect(screen.getByText(/Rows 26–50 of 60/)).toBeInTheDocument()
    expect(screen.queryByText('r0')).not.toBeInTheDocument()
    const offsets = fetchMock.mock.calls
      .filter(([url]) => String(url) === '/api/bulk/preview')
      .map(([, init]) => (JSON.parse(String((init as RequestInit).body)) as { offset: number }).offset)
    expect(offsets).toEqual([0, 25])
  })

  it('downloads the SQL template for the selected entity', async () => {
    const template = {
      entity: 'CC.Customer',
      table: 'cc$customer',
      filename: 'CC.Customer_template.sql',
      sql: 'INSERT INTO [cc$customer] ([name]) VALUES (NULL);',
    }
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => jsonResponse(template),
    )
    vi.stubGlobal('fetch', fetchMock)
    let clicked: { href: string; download: string } | undefined
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked = { href: this.getAttribute('href') ?? '', download: this.download }
    })

    render(<BulkImportPanel entity="CC.Customer" databaseName="mxloan" />)
    fireEvent.click(screen.getByRole('button', { name: 'Export SQL template' }))

    await waitFor(() => expect(clicked).toBeDefined())
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/bulk/template')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ entity: 'CC.Customer' })
    expect(clicked?.download).toBe('CC.Customer_template.sql')
    expect(decodeURIComponent(clicked?.href ?? '')).toContain(
      'INSERT INTO [cc$customer] ([name]) VALUES (NULL);',
    )
  })
})

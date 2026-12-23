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

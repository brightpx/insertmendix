import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HomePage } from './HomePage'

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

const customer = { entityName: 'MyModule.Customer', tableName: 'customer', specialization: false }
const order = { entityName: 'MyModule.Order', tableName: 'order', specialization: false }

const customerDetail = {
  attributes: [
    { name: 'Name', column: 'name', type: 30, length: 50, autoNumber: false, sqlType: 'nvarchar' },
  ],
  associations: [],
  shortId: '95',
  objectSequence: '3',
}

const orderDetail = {
  attributes: [
    { name: 'Total', column: 'total', type: 10, length: null, autoNumber: false, sqlType: 'decimal' },
  ],
  associations: [],
  shortId: '96',
  objectSequence: '7',
}

function fillConnectionForm() {
  fireEvent.change(screen.getByLabelText('Database'), { target: { value: 'mendix' } })
  fireEvent.change(screen.getByLabelText('User'), { target: { value: 'mx' } })
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } })
}

describe('HomePage', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('loads the selected entity and edits a row for inserting', async () => {
    const fetchMock = mockFetch({
      '/api/connect': () => ({ ok: true, entities: [customer] }),
      '/api/entities/MyModule.Customer': () => customerDetail,
      '/api/sql/preview': () => ({
        sql: 'INSERT INTO [customer] ([name]) VALUES (@p1)',
        params: ['Ada'],
        ids: [],
      }),
    })
    render(<HomePage />)
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))

    // The first entity is selected and its detail loaded into the rows editor.
    expect(await screen.findByRole('columnheader', { name: 'Name' })).toBeInTheDocument()
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('/api/entities/MyModule.Customer')),
    ).toBe(true)

    // A new row is typed, and the insert panel previews it.
    fireEvent.click(screen.getByRole('button', { name: 'Add row' }))
    expect(screen.getByLabelText('Name row 1')).toBeInTheDocument()
    expect(
      await screen.findByText('INSERT INTO [customer] ([name]) VALUES (@p1)'),
    ).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Insert' })).toBeInTheDocument()
  })

  it('resets the rows when the selected entity changes', async () => {
    mockFetch({
      '/api/connect': () => ({ ok: true, entities: [customer, order] }),
      '/api/entities/MyModule.Customer': () => customerDetail,
      '/api/entities/MyModule.Order': () => orderDetail,
      '/api/sql/preview': () => ({ sql: 'INSERT ...', params: [], ids: [] }),
    })
    render(<HomePage />)
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))

    await screen.findByRole('columnheader', { name: 'Name' })
    fireEvent.click(screen.getByRole('button', { name: 'Add row' }))
    expect(screen.getByLabelText('Name row 1')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Entity'), { target: { value: 'MyModule.Order' } })

    expect(await screen.findByRole('columnheader', { name: 'Total' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Name row 1')).not.toBeInTheDocument()
  })

  it('resets the rows when the connection is made again', async () => {
    mockFetch({
      '/api/connect': () => ({ ok: true, entities: [customer] }),
      '/api/entities/MyModule.Customer': () => customerDetail,
      '/api/sql/preview': () => ({ sql: 'INSERT ...', params: [], ids: [] }),
    })
    render(<HomePage />)
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await screen.findByRole('columnheader', { name: 'Name' })
    fireEvent.click(screen.getByRole('button', { name: 'Add row' }))
    expect(screen.getByLabelText('Name row 1')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))

    expect(screen.queryByLabelText('Name row 1')).not.toBeInTheDocument()
    expect(await screen.findByRole('columnheader', { name: 'Name' })).toBeInTheDocument()
  })
})

import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConnectionPanel } from './ConnectionPanel'

/** A minimal fetch Response: the panel only reads ok, status and json(). */
function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response
}

function fillConnectionForm() {
  fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'localhost' } })
  fireEvent.change(screen.getByLabelText('Database'), { target: { value: 'mendix' } })
  fireEvent.change(screen.getByLabelText('User'), { target: { value: 'mx' } })
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } })
}

describe('ConnectionPanel', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('posts the connection and shows the returned entity names', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        ok: true,
        entities: [
          { entityName: 'Customer', tableName: 'customer', specialization: false },
          { entityName: 'Order', tableName: 'order', specialization: false },
        ],
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    render(<ConnectionPanel />)
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))

    expect(await screen.findByRole('option', { name: 'Customer' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Order' })).toBeInTheDocument()

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/connect')
    expect(init.method).toBe('POST')
    expect(init.headers).toEqual(expect.objectContaining({ 'x-session-id': expect.any(String) }))
    expect(JSON.parse(init.body as string)).toEqual({
      dialect: 'postgres',
      host: 'localhost',
      port: 5432,
      database: 'mendix',
      user: 'mx',
      password: 'secret',
    })
    // The session id (and the credentials) stay in memory: nothing is persisted.
    expect(localStorage).toHaveLength(0)
  })

  it('shows the server error message when connecting fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ error: 'Could not connect to the database' }, 502)),
    )

    render(<ConnectionPanel />)
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not connect to the database')
  })

  it('lists specialization entities as disabled with the reason', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          ok: true,
          entities: [
            { entityName: 'Customer', tableName: 'customer', specialization: false },
            { entityName: 'SpecialCustomer', tableName: 'special_customer', specialization: true },
          ],
        }),
      ),
    )

    render(<ConnectionPanel />)
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))

    expect(await screen.findByRole('option', { name: /SpecialCustomer/ })).toBeDisabled()
  })

  it('follows the dialect with the default port', () => {
    render(<ConnectionPanel />)

    expect(screen.getByLabelText('Port')).toHaveValue(5432)

    fireEvent.change(screen.getByLabelText('Dialect'), { target: { value: 'sqlserver' } })

    expect(screen.getByLabelText('Port')).toHaveValue(1433)
  })
})

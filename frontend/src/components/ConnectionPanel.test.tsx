import { fireEvent, render, screen, waitFor } from '@testing-library/react'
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

  it('posts the connection and hands the entities to the sidebar', async () => {
    const entities = [
      { entityName: 'Customer', tableName: 'customer', specialization: false },
      { entityName: 'Order', tableName: 'order', specialization: false },
    ]
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true, entities }))
    vi.stubGlobal('fetch', fetchMock)
    const onEntitiesChange = vi.fn()
    const onEntitySelected = vi.fn()

    render(
      <ConnectionPanel onEntitiesChange={onEntitiesChange} onEntitySelected={onEntitySelected} />,
    )
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))

    await waitFor(() => expect(onEntitiesChange).toHaveBeenLastCalledWith(entities))
    // The first selectable entity is picked automatically.
    expect(onEntitySelected).toHaveBeenLastCalledWith('Customer')
    // The entity picker is not rendered inside the form anymore.
    expect(screen.queryByLabelText('Entity')).not.toBeInTheDocument()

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

  it('skips specialization entities when auto-selecting', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          ok: true,
          entities: [
            { entityName: 'SpecialCustomer', tableName: 'special_customer', specialization: true },
            { entityName: 'Customer', tableName: 'customer', specialization: false },
          ],
        }),
      ),
    )
    const onEntitySelected = vi.fn()

    render(<ConnectionPanel onEntitySelected={onEntitySelected} />)
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))

    await waitFor(() => expect(onEntitySelected).toHaveBeenLastCalledWith('Customer'))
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

  it('test connection calls the test endpoint and reports success', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }))
    vi.stubGlobal('fetch', fetchMock)
    const onTestSucceeded = vi.fn()

    render(<ConnectionPanel onTestSucceeded={onTestSucceeded} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'mxloan' } })
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }))

    expect(await screen.findByRole('status')).toHaveTextContent(
      'Connection successful: localhost:5432/mendix',
    )
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/connect/test')
    expect(init.method).toBe('POST')
    expect(onTestSucceeded).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'mxloan' }),
    )
  })

  it('hides the form entirely when showForm is false', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          ok: true,
          entities: [{ entityName: 'Customer', tableName: 'customer', specialization: false }],
        }),
      ),
    )

    const onEntitySelected = vi.fn()
    const { rerender } = render(
      <ConnectionPanel showForm onEntitySelected={onEntitySelected} />,
    )
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(onEntitySelected).toHaveBeenCalledWith('Customer'))

    rerender(<ConnectionPanel showForm={false} onEntitySelected={onEntitySelected} />)
    expect(screen.queryByRole('heading', { name: 'Add connection' })).not.toBeInTheDocument()
    expect(screen.queryByText('Entity')).not.toBeInTheDocument()
  })

  it('follows the dialect with the default port', () => {
    render(<ConnectionPanel />)

    expect(screen.getByLabelText('Port')).toHaveValue(5432)

    fireEvent.change(screen.getByLabelText('Dialect'), { target: { value: 'sqlserver' } })

    expect(screen.getByLabelText('Port')).toHaveValue(1433)
  })
})

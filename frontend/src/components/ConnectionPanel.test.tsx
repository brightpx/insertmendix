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

/** The entity datalist's options: the autocomplete suggestions. */
function entityOptions(): HTMLOptionElement[] {
  return Array.from(document.querySelectorAll<HTMLOptionElement>('datalist option'))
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

    await screen.findByLabelText('Entity')
    expect(screen.getByLabelText('Entity')).toHaveValue('Customer')
    expect(entityOptions().map((option) => option.value)).toEqual(['Customer', 'Order'])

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

    await screen.findByLabelText('Entity')
    const special = entityOptions().find((option) => option.value === 'SpecialCustomer')
    expect(special).toBeDefined()
    expect(special).toBeDisabled()
    expect(special?.label).toBe('SpecialCustomer (specialization - not supported yet)')
  })

  it('autocompletes the entity name to the catalog spelling', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          ok: true,
          entities: [
            { entityName: 'MyModule.Customer', tableName: 'customer', specialization: false },
            { entityName: 'MyModule.Order', tableName: 'order', specialization: false },
          ],
        }),
      ),
    )

    render(<ConnectionPanel />)
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))

    const input = await screen.findByLabelText('Entity')
    expect(input).toHaveValue('MyModule.Customer')

    // Typing a complete name in a different case selects its exact spelling.
    fireEvent.change(input, { target: { value: 'mymodule.order' } })
    fireEvent.blur(input)
    expect(input).toHaveValue('MyModule.Order')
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

  it('hides the form when showForm is false and keeps the entity picker', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          ok: true,
          entities: [{ entityName: 'Customer', tableName: 'customer', specialization: false }],
        }),
      ),
    )

    const { rerender } = render(<ConnectionPanel showForm />)
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await screen.findByLabelText('Entity')

    rerender(<ConnectionPanel showForm={false} />)
    expect(screen.queryByRole('heading', { name: 'Add connection' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Entity')).toHaveValue('Customer')
  })

  it('follows the dialect with the default port', () => {
    render(<ConnectionPanel />)

    expect(screen.getByLabelText('Port')).toHaveValue(5432)

    fireEvent.change(screen.getByLabelText('Dialect'), { target: { value: 'sqlserver' } })

    expect(screen.getByLabelText('Port')).toHaveValue(1433)
  })
})

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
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

interface StoredConnection {
  name: string
  value: {
    dialect: string
    host: string
    port: string
    database: string
    user: string
    password: string
    schema: string
  }
}

/** The backend connections file, simulated in memory across a test. */
let backendConnections: StoredConnection[] = []

/** Routes fetch calls by path fragment; an unmatched path fails the test loudly. */
function mockFetch(routes: Record<string, (body?: unknown) => unknown>) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url)
    // Match the connections file before the routes: '/api/connections' also
    // contains the '/api/connect' fragment.
    if (path.endsWith('/api/connections')) {
      if ((init?.method ?? 'GET') === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { connections: StoredConnection[] }
        backendConnections = body.connections
      }
      return jsonResponse({ connections: backendConnections })
    }
    for (const [fragment, handler] of Object.entries(routes)) {
      if (path.includes(fragment)) {
        const body = init?.body === undefined ? undefined : JSON.parse(String(init.body))
        return jsonResponse(handler(body))
      }
    }
    if (path.includes('/api/session')) {
      return jsonResponse({ connected: true })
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

/** The app now opens on the Data Browser tab; tests for the Insert tab navigate there. */
function goToInsert() {
  fireEvent.click(screen.getByRole('button', { name: 'Insert' }))
}

function openConnectionForm() {
  fireEvent.click(screen.getByRole('button', { name: 'Add connection' }))
}

function fillConnectionForm() {
  fireEvent.change(screen.getByLabelText('Database'), { target: { value: 'mendix' } })
  fireEvent.change(screen.getByLabelText('User'), { target: { value: 'mx' } })
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } })
}

/** The connections currently saved in the backend file (in-memory fake). */
function storedConnections(): StoredConnection[] {
  return backendConnections
}

describe('HomePage', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
    sessionStorage.clear()
    backendConnections = []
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
    openConnectionForm()
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    goToInsert()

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
    openConnectionForm()
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    goToInsert()

    await screen.findByRole('columnheader', { name: 'Name' })
    fireEvent.click(screen.getByRole('button', { name: 'Add row' }))
    expect(screen.getByLabelText('Name row 1')).toBeInTheDocument()

    // The tables live in the sidebar: clicking one selects it.
    fireEvent.click(screen.getByRole('button', { name: /MyModule\.Order/ }))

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
    openConnectionForm()
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    goToInsert()
    await screen.findByRole('columnheader', { name: 'Name' })
    fireEvent.click(screen.getByRole('button', { name: 'Add row' }))
    expect(screen.getByLabelText('Name row 1')).toBeInTheDocument()

    // After the first connect the form is hidden: reopen it from the sidebar.
    fireEvent.click(screen.getByRole('button', { name: 'Add connection' }))
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    goToInsert()

    expect(screen.queryByLabelText('Name row 1')).not.toBeInTheDocument()
    expect(await screen.findByRole('columnheader', { name: 'Name' })).toBeInTheDocument()
  })

  it('hides the connection form after connecting and opens it as a popup from the sidebar', async () => {
    mockFetch({
      '/api/connect': () => ({ ok: true, entities: [customer] }),
      '/api/entities/MyModule.Customer': () => customerDetail,
    })
    render(<HomePage />)
    // A fresh page does not pop the connection form up; the sidebar opens it.
    expect(screen.queryByRole('heading', { name: 'Add connection' })).not.toBeInTheDocument()
    openConnectionForm()
    expect(screen.getByRole('heading', { name: 'Add connection' })).toBeInTheDocument()

    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    goToInsert()

    await screen.findByRole('columnheader', { name: 'Name' })
    expect(screen.queryByRole('heading', { name: 'Add connection' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Add connection' }))
    expect(screen.getByRole('heading', { name: 'Add connection' })).toBeInTheDocument()
    // It is a popup over a backdrop, with the form empty again.
    expect(document.querySelector('.connection-backdrop')).not.toBeNull()
    expect(screen.getByLabelText('Database')).toHaveValue('')
  })

  it('saves the connection automatically and can delete it', async () => {
    mockFetch({
      '/api/connect': () => ({ ok: true, entities: [customer] }),
      '/api/entities/MyModule.Customer': () => customerDetail,
    })
    render(<HomePage />)
    openConnectionForm()
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    goToInsert()

    await screen.findByRole('columnheader', { name: 'Name' })
    // Saved under the database name when no name was typed, and marked connected.
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Connect now' })).toBeInTheDocument()
    expect(screen.getByText('Connected')).toBeInTheDocument()
    await waitFor(() =>
      expect(storedConnections().map((entry) => entry.name)).toEqual(['mendix']),
    )
    expect(storedConnections()[0]?.value.database).toBe('mendix')

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(storedConnections()).toEqual([]))
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
  })

  it('edits a saved connection and replaces its entry', async () => {
    mockFetch({
      '/api/connect': () => ({ ok: true, entities: [customer] }),
      '/api/entities/MyModule.Customer': () => customerDetail,
    })
    render(<HomePage />)
    openConnectionForm()
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    goToInsert()
    await screen.findByRole('columnheader', { name: 'Name' })

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    // The popup opens filled with the saved connection.
    expect(screen.getByLabelText('Database')).toHaveValue('mendix')
    expect(screen.getByLabelText('Name')).toHaveValue('mendix')

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'prod' } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    goToInsert()

    await screen.findByRole('columnheader', { name: 'Name' })
    await waitFor(() =>
      expect(storedConnections().map((entry) => entry.name)).toEqual(['prod']),
    )
    expect(screen.queryByRole('heading', { name: 'Add connection' })).not.toBeInTheDocument()
  })

  it('auto-saves a connection after a successful test', async () => {
    mockFetch({
      '/api/connect/test': () => ({ ok: true }),
      '/api/connect': () => ({ ok: true, entities: [customer] }),
      '/api/entities/MyModule.Customer': () => customerDetail,
    })
    render(<HomePage />)
    openConnectionForm()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'mxloan' } })
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }))

    await screen.findByRole('status')
    await waitFor(() =>
      expect(storedConnections().map((entry) => entry.name)).toEqual(['mxloan']),
    )
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument()
  })

  it('lists all tables in the sidebar with a search box and selects by clicking', async () => {
    mockFetch({
      '/api/connect': () => ({ ok: true, entities: [customer, order] }),
      '/api/entities/MyModule.Customer': () => customerDetail,
      '/api/entities/MyModule.Order': () => orderDetail,
    })
    render(<HomePage />)
    openConnectionForm()
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    goToInsert()
    await screen.findByRole('columnheader', { name: 'Name' })

    // Every table is listed in the sidebar; the selected one is marked.
    expect(screen.getByRole('button', { name: /MyModule\.Customer/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByRole('button', { name: /MyModule\.Order/ })).toBeInTheDocument()
    // No entity dropdown in the main page anymore.
    expect(screen.queryByLabelText('Entity')).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Search tables'), { target: { value: 'ord' } })
    expect(screen.queryByRole('button', { name: /MyModule\.Customer/ })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /MyModule\.Order/ }))
    expect(await screen.findByRole('columnheader', { name: 'Total' })).toBeInTheDocument()
  })

  it('clears the Connected badge when the backend session is lost', async () => {
    let alive = true
    mockFetch({
      '/api/connect': () => ({ ok: true, entities: [customer] }),
      '/api/entities/MyModule.Customer': () => customerDetail,
      '/api/session': () => ({ connected: alive }),
    })
    render(<HomePage />)
    openConnectionForm()
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    goToInsert()
    await screen.findByRole('columnheader', { name: 'Name' })
    expect(screen.getByText('Connected')).toBeInTheDocument()

    alive = false
    fireEvent(window, new Event('focus'))

    await waitFor(() => expect(screen.queryByText('Connected')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Connect now' })).toBeInTheDocument()
    expect(screen.getByText('Connect to a database to list its tables.')).toBeInTheDocument()
  })

  it('loads saved connections from the backend file', async () => {
    backendConnections = [
      {
        name: 'mxloan',
        value: {
          dialect: 'sqlserver',
          host: 'localhost',
          port: '1433',
          database: 'mxloan',
          user: 'sa',
          password: 'secret',
          schema: '',
        },
      },
    ]
    mockFetch({})
    render(<HomePage />)

    expect(await screen.findByRole('button', { name: 'Connect now' })).toBeInTheDocument()
    expect(screen.getByText('mxloan')).toBeInTheDocument()
  })

  it('restores the connection after a page refresh', async () => {
    mockFetch({
      '/api/session': () => ({ connected: true, database: 'mendix' }),
      '/api/connect': () => ({ ok: true, entities: [customer] }),
      '/api/entities/MyModule.Customer': () => customerDetail,
      '/api/entities': () => [customer],
    })
    const first = render(<HomePage />)
    openConnectionForm()
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await screen.findByText('Connected')
    await waitFor(() =>
      expect(storedConnections().map((entry) => entry.name)).toEqual(['mendix']),
    )
    first.unmount()

    // A refresh mounts a fresh page; the open backend session and the saved
    // connection name put the Connected state and tables back.
    render(<HomePage />)
    expect(await screen.findByText('Connected')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Add connection' })).not.toBeInTheDocument()
    goToInsert()
    expect(
      await screen.findByRole('columnheader', { name: 'Name' }, { timeout: 3000 }),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /MyModule\.Customer/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
  })

  it('reconnects from the saved file when the backend session is gone after a refresh', async () => {
    let sessionAlive = false
    backendConnections = [
      {
        name: 'mxloan',
        value: {
          dialect: 'sqlserver',
          host: 'localhost',
          port: '1433',
          database: 'mendix',
          user: 'sa',
          password: 'secret',
          schema: '',
        },
      },
    ]
    localStorage.setItem('insertmendix.activeConnection.v1', 'mxloan')
    mockFetch({
      '/api/session': () =>
        sessionAlive ? { connected: true, database: 'mendix' } : { connected: false },
      '/api/connect': () => {
        sessionAlive = true
        return { ok: true, entities: [customer] }
      },
      '/api/entities/MyModule.Customer': () => customerDetail,
      '/api/entities': () => [customer],
    })
    render(<HomePage />)

    expect(await screen.findByText('Connected')).toBeInTheDocument()
    goToInsert()
    expect(await screen.findByRole('columnheader', { name: 'Name' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /MyModule\.Customer/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
  })

  it('defaults to the most recently saved connection when none was last used here', async () => {
    const entry = (name: string, database: string) => ({
      name,
      value: {
        dialect: 'sqlserver',
        host: 'localhost',
        port: '1433',
        database,
        user: 'sa',
        password: 'secret',
        schema: '',
      },
    })
    backendConnections = [entry('firstdb', 'firstdb'), entry('mxloan', 'mendix')]
    const connectBodies: { database?: string }[] = []
    let sessionAlive = false
    mockFetch({
      '/api/session': () =>
        sessionAlive ? { connected: true, database: 'mendix' } : { connected: false },
      '/api/connect': (body) => {
        connectBodies.push(body as { database?: string })
        sessionAlive = true
        return { ok: true, entities: [customer] }
      },
      '/api/entities/MyModule.Customer': () => customerDetail,
      '/api/entities': () => [customer],
    })
    const { container } = render(<HomePage />)

    expect(await screen.findByText('Connected')).toBeInTheDocument()
    await waitFor(() => expect(connectBodies.map((body) => body.database)).toEqual(['mendix']))
    expect(container.querySelector('.current-db-chip')?.textContent).toContain('mendix')
    expect(localStorage.getItem('insertmendix.activeConnection.v1')).toBe('mxloan')
  })

  it('migrates connections from old localStorage into the backend file', async () => {
    localStorage.setItem(
      'insertmendix.savedConnections.v1',
      JSON.stringify([
        {
          name: 'legacy',
          value: {
            dialect: 'postgres',
            host: 'localhost',
            port: '5432',
            database: 'mendix',
            user: 'mx',
            password: 'secret',
            schema: '',
          },
        },
      ]),
    )
    mockFetch({})
    render(<HomePage />)

    await waitFor(() =>
      expect(storedConnections().map((entry) => entry.name)).toEqual(['legacy']),
    )
    expect(localStorage.getItem('insertmendix.savedConnections.v1')).toBeNull()
    expect(await screen.findByRole('button', { name: 'Connect now' })).toBeInTheDocument()
  })

  it('opens on the Data Browser tab by default and switches between the menus', () => {
    mockFetch({})
    render(<HomePage />)

    // Default tab at load: Data Browser, with the SQL Console on the same page.
    // (The Data Browser card itself carries no heading.)
    expect(screen.queryByRole('heading', { name: 'Data Browser' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'SQL Console' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'insertmendix' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'SQL Console' })).not.toBeInTheDocument()
    expect(screen.getAllByText('Connect to a database first.')).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: 'Insert' }))
    expect(screen.getByRole('heading', { name: 'insertmendix' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'SQL Console' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Data Browser' }))
    expect(screen.getByRole('heading', { name: 'SQL Console' })).toBeInTheDocument()
  })

  it('collapses the sidebar and shows the current database in the topbar', async () => {
    mockFetch({
      '/api/connect': () => ({ ok: true, entities: [customer] }),
      '/api/entities/MyModule.Customer': () => customerDetail,
    })
    const { container } = render(<HomePage />)

    const chip = () => container.querySelector('.current-db-chip')
    expect(chip()?.textContent).toContain('Not connected')
    // The sidebar starts collapsed by default.
    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
    expect(container.querySelector('.sidebar-collapsed .sidebar')).not.toBeNull()

    openConnectionForm()
    fillConnectionForm()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    goToInsert()
    await screen.findByRole('columnheader', { name: 'Name' })
    expect(chip()?.textContent).toContain('mendix')

    fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }))
    expect(screen.getByRole('button', { name: 'Collapse sidebar' })).toHaveAttribute(
      'aria-expanded',
      'true',
    )
    expect(container.querySelector('.sidebar-open .sidebar')).not.toBeNull()
    expect(container.querySelector('.sidebar-collapsed')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
    expect(container.querySelector('.sidebar-collapsed .sidebar')).not.toBeNull()
    // The current database stays visible in the topbar while collapsed.
    expect(chip()?.textContent).toContain('mendix')
  })

  it('defaults to the dark theme and switches to light from the header', async () => {
    mockFetch({})
    const { container } = render(<HomePage />)

    expect(container.querySelector('.app-shell')).toHaveAttribute('data-theme', 'dark')
    fireEvent.click(screen.getByRole('button', { name: 'Switch to light theme' }))
    expect(container.querySelector('.app-shell')).toHaveAttribute('data-theme', 'light')
    expect(localStorage.getItem('insertmendix.theme.v1')).toBe('light')
    expect(screen.getByRole('button', { name: 'Switch to dark theme' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Switch to dark theme' }))
    expect(container.querySelector('.app-shell')).toHaveAttribute('data-theme', 'dark')
    expect(localStorage.getItem('insertmendix.theme.v1')).toBe('dark')
  })

  it('defaults to a smaller font size and lets the header buttons adjust it', async () => {
    mockFetch({})
    const { container } = render(<HomePage />)

    expect(screen.getByLabelText('Font size: 13px')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Decrease font size' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: 'Increase font size' }))
    expect(screen.getByLabelText('Font size: 14px')).toBeInTheDocument()
    expect(localStorage.getItem('insertmendix.fontSize.v1')).toBe('14')
    expect(
      container.querySelector('.app-shell')?.getAttribute('style'),
    ).toContain('--app-font-size: 14px')

    fireEvent.click(screen.getByRole('button', { name: 'Decrease font size' }))
    fireEvent.click(screen.getByRole('button', { name: 'Decrease font size' }))
    expect(screen.getByLabelText('Font size: 12px')).toBeInTheDocument()
  })

  it('lets the topbar database chip open a menu to pick another saved database', async () => {
    const entry = (name: string, database: string, host: string) => ({
      name,
      value: {
        dialect: 'sqlserver',
        host,
        port: '1433',
        database,
        user: 'sa',
        password: 'secret',
        schema: '',
      },
    })
    backendConnections = [entry('mxloan', 'mxloan', 'localhost'), entry('otherdb', 'otherdb', 'db2')]
    const fetchMock = mockFetch({
      '/api/connect': () => ({ ok: true, entities: [customer] }),
      '/api/entities/MyModule.Customer': () => customerDetail,
    })
    render(<HomePage />)

    const chipButton = () => screen.getByRole('button', { name: /Current database:/ })
    expect(chipButton()).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(chipButton())
    expect(chipButton()).toHaveAttribute('aria-expanded', 'true')
    const option = await screen.findByRole('option', { name: /otherdb/ })
    expect(option).toHaveTextContent('SQL Server · db2:1433 · otherdb')

    fireEvent.click(option)
    await screen.findByText('Connected')
    goToInsert()
    await screen.findByRole('columnheader', { name: 'Name' }, { timeout: 3000 })
    expect(chipButton().textContent).toContain('otherdb')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()

    // Escape and an outside click both close the menu.
    fireEvent.click(chipButton())
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()

    fireEvent.click(chipButton())
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()

    // Picking the already-connected database closes without reconnecting.
    const connectCalls = () =>
      fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/connect')).length
    const before = connectCalls()
    fireEvent.click(chipButton())
    const activeOption = await screen.findByRole('option', { name: /otherdb/ })
    expect(activeOption).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(activeOption)
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(connectCalls()).toBe(before)
  })

  it('closes the connection popup with Cancel, the close button, backdrop and Escape', () => {
    mockFetch({})
    render(<HomePage />)
    const heading = () => screen.queryByRole('heading', { name: 'Add connection' })
    expect(heading()).not.toBeInTheDocument()
    openConnectionForm()
    expect(heading()).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(heading()).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Add connection' }))
    expect(heading()).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close connection popup' }))
    expect(heading()).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Add connection' }))
    fireEvent.click(document.querySelector('.connection-backdrop')!)
    expect(heading()).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Add connection' }))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(heading()).not.toBeInTheDocument()
  })
})


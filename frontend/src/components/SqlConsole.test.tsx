import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  aliasForTable,
  applyAutoAliases,
  computeSqlSuggestions,
  resolveQueryEntity,
  runnableSql,
  TABLE_DRAG_TYPE,
} from '../sqlSuggestions'
import { SqlConsole } from './SqlConsole'

const entities = [
  { entityName: 'CC.Customer', tableName: 'cc$customer', specialization: false },
  { entityName: 'MyModule.Customer', tableName: 'customer', specialization: false },
]

describe('computeSqlSuggestions', () => {
  it('suggests tables containing the fragment typed after FROM cc.', () => {
    const text = 'SELECT * FROM cc.'
    const result = computeSqlSuggestions({
      text,
      pos: text.length,
      entities,
      columnsByEntity: new Map(),
    })
    // The dot-range replacement happens in each option's apply, not via from.
    expect(result?.from).toBe(text.length)
    expect(result?.options.map((option) => option.label)).toContain('cc$customer')
  })

  it('ranks tables starting with the fragment first (cc$customer over ca$condo)', () => {
    const text = 'SELECT * FROM cc'
    const result = computeSqlSuggestions({
      text,
      pos: text.length,
      entities: [
        { entityName: 'CA.Condo', tableName: 'ca$condo', specialization: false },
        { entityName: 'CC.Customer', tableName: 'cc$customer', specialization: false },
        { entityName: 'CC.Address', tableName: 'cc$address', specialization: false },
      ],
      columnsByEntity: new Map(),
    })

    expect(result?.options.map((option) => option.label)).not.toContain('ca$condo')
    const customer = result?.options.find((option) => option.label === 'cc$customer')
    expect(customer?.boost).toBe(100)
    expect(result?.options[0]?.label).toMatch(/^cc\$/)
  })

  it('resolves the queried entity a SELECT reads from', () => {
    expect(
      resolveQueryEntity('SELECT * FROM cc$customer', entities)?.entityName,
    ).toBe('CC.Customer')
    expect(
      resolveQueryEntity('SELECT * FROM dbo.[cc$customer] c', entities)?.tableName,
    ).toBe('cc$customer')
    expect(resolveQueryEntity('SELECT 1', entities)).toBeUndefined()
  })

  it('appends the table alias when a FROM table is accepted with Tab/Enter', () => {
    expect(aliasForTable('cc$customer')).toBe('cc')
    expect(aliasForTable('customer')).toBe('customer')

    const text = 'SELECT * FROM cc$cu'
    const result = computeSqlSuggestions({
      text,
      pos: text.length,
      entities,
      columnsByEntity: new Map(),
    })
    const option = result?.options.find((entry) => entry.label === 'cc$customer')
    const apply = option?.apply
    expect(apply).toBeTypeOf('function')

    let dispatched: unknown
    const fakeView = {
      state: {
        doc: {
          length: text.length,
          sliceString: (from: number, to: number) => text.slice(from, to),
        },
      },
      dispatch: (spec: unknown) => {
        dispatched = spec
      },
    }
    if (typeof apply !== 'function') throw new Error('expected a completion apply function')
    apply(fakeView as never, option!, result!.from, text.length)
    expect(dispatched).toEqual(
      expect.objectContaining({
        changes: { from: result!.from, to: text.length, insert: 'cc$customer cc' },
        selection: { anchor: result!.from + 'cc$customer cc'.length },
      }),
    )
  })

  it('does not append a table alias after INSERT INTO (that is a syntax error)', () => {
    const text = 'INSERT INTO cc$cu'
    const result = computeSqlSuggestions({
      text,
      pos: text.length,
      entities,
      columnsByEntity: new Map(),
    })
    const option = result?.options.find((entry) => entry.label === 'cc$customer')
    // No custom apply: the default inserts the label only.
    // `INSERT INTO cc$customer cc (...)` would not parse.
    expect(option?.apply).toBeUndefined()

    // Auto-aliasing on run must likewise skip the INTO target and alias the
    // FROM table instead.
    expect(
      applyAutoAliases(
        'INSERT INTO cc$customer SELECT cc.active FROM cc$customer',
        entities,
      ),
    ).toBe('INSERT INTO cc$customer SELECT cc.active FROM cc$customer cc')
  })

  it('auto-aliases a qualifier with no FROM alias so the query cannot error on it', () => {
    expect(
      applyAutoAliases('SELECT * FROM cc$customer WHERE cc.active = 0', entities),
    ).toBe('SELECT * FROM cc$customer cc WHERE cc.active = 0')
    expect(
      applyAutoAliases('SELECT * FROM dbo.[cc$customer] WHERE cc.active = 0', entities),
    ).toBe('SELECT * FROM dbo.[cc$customer] cc WHERE cc.active = 0')
    expect(
      applyAutoAliases('SELECT * FROM cc$customer WHERE customer.active = 0', entities),
    ).toBe('SELECT * FROM cc$customer customer WHERE customer.active = 0')
    // Already aliased, fully qualified, or unrelated qualifiers stay untouched.
    expect(
      applyAutoAliases('SELECT * FROM cc$customer cc WHERE cc.active = 0', entities),
    ).toBe('SELECT * FROM cc$customer cc WHERE cc.active = 0')
    expect(
      applyAutoAliases('SELECT * FROM cc$customer WHERE cc$customer.active = 0', entities),
    ).toBe('SELECT * FROM cc$customer WHERE cc$customer.active = 0')
    expect(
      applyAutoAliases('SELECT * FROM cc$customer WHERE other.active = 0', entities),
    ).toBe('SELECT * FROM cc$customer WHERE other.active = 0')
  })

  it('shortens the administration module alias to am everywhere', () => {
    const adminEntities = [
      ...entities,
      {
        entityName: 'Administration.Channel',
        tableName: 'administration$channel',
        specialization: false,
      },
    ]
    expect(aliasForTable('administration$channel')).toBe('am')
    expect(aliasForTable('administration$api')).toBe('am')

    // A completion accepted after FROM appends the short alias.
    const text = 'SELECT * FROM administration$chan'
    const result = computeSqlSuggestions({
      text,
      pos: text.length,
      entities: adminEntities,
      columnsByEntity: new Map(),
    })
    const option = result?.options.find(
      (entry) => entry.label === 'administration$channel',
    )
    const apply = option?.apply
    expect(apply).toBeTypeOf('function')
    if (typeof apply !== 'function') throw new Error('expected a completion apply function')
    let dispatched: unknown
    const fakeView = {
      state: {
        doc: {
          length: text.length,
          sliceString: (from: number, to: number) => text.slice(from, to),
        },
      },
      dispatch: (spec: unknown) => {
        dispatched = spec
      },
    }
    apply(fakeView as never, option!, result!.from, text.length)
    expect(dispatched).toEqual(
      expect.objectContaining({
        changes: {
          from: result!.from,
          to: text.length,
          insert: 'administration$channel am',
        },
      }),
    )

    // The run-time auto-alias uses the same short alias.
    expect(
      applyAutoAliases(
        'SELECT * FROM administration$channel WHERE am.active = 0',
        adminEntities,
      ),
    ).toBe('SELECT * FROM administration$channel am WHERE am.active = 0')

    // Existing alias text (any spelling, e.g. the old long alias) is not
    // duplicated with a second alias after the completion.
    const full = 'SELECT * FROM administration$chan administration'
    const cursor = 'SELECT * FROM administration$chan'.length
    const result2 = computeSqlSuggestions({
      text: full,
      pos: cursor,
      entities: adminEntities,
      columnsByEntity: new Map(),
    })
    const option2 = result2?.options.find(
      (entry) => entry.label === 'administration$channel',
    )
    const apply2 = option2?.apply
    if (typeof apply2 !== 'function') throw new Error('expected a completion apply function')
    let dispatched2: unknown
    const fakeView2 = {
      state: {
        doc: {
          length: full.length,
          sliceString: (from: number, to: number) => full.slice(from, to),
        },
      },
      dispatch: (spec: unknown) => {
        dispatched2 = spec
      },
    }
    apply2(fakeView2 as never, option2!, result2!.from, cursor)
    expect(dispatched2).toEqual(
      expect.objectContaining({
        changes: {
          from: result2!.from,
          to: cursor,
          insert: 'administration$channel',
        },
      }),
    )
  })

  it('suggests columns of the mentioned table in the SELECT list', () => {
    const text = 'SELECT na FROM cc$customer'
    const result = computeSqlSuggestions({
      text,
      pos: text.indexOf('na') + 2,
      entities,
      columnsByEntity: new Map([
        [
          'CC.Customer',
          [
            { name: 'id', dataType: 'bigint', nullable: false, primaryKey: true },
            { name: 'name', dataType: 'nvarchar', nullable: true, primaryKey: false },
          ],
        ],
      ]),
    })
    expect(result?.options.map((option) => option.label)).toContain('name')
  })

  it('suggests columns after an alias dot', () => {
    const text = 'SELECT * FROM cc$customer c WHERE c.na'
    const result = computeSqlSuggestions({
      text,
      pos: text.length,
      entities,
      columnsByEntity: new Map([
        [
          'CC.Customer',
          [{ name: 'name', dataType: 'nvarchar', nullable: true, primaryKey: false }],
        ],
      ]),
    })
    expect(result?.options.map((option) => option.label)).toEqual(['name'])
  })
})

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as Response
}

describe('SqlConsole', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('hands a SELECT result to the Data Browser grid instead of rendering it here', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse({
        kind: 'select',
        columns: ['id', 'name'],
        rows: [
          ['1', 'Ada'],
          ['2', null],
        ],
        rowCount: 2,
        truncated: false,
        durationMs: 5,
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const onResult = vi.fn()
    render(
      <SqlConsole
        databaseName="mendix"
        entities={entities}
        dialect="sqlserver"
        initialSql="SELECT id, name FROM [customer]"
        onResult={onResult}
      />,
    )
    expect(screen.getByLabelText('SQL query')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Run query' }))

    expect(await screen.findByText(/2 rows in 5 ms/)).toBeInTheDocument()
    expect(screen.getByText(/shown in the Data Browser grid below/)).toBeInTheDocument()
    // The console itself renders no result table anymore.
    expect(screen.queryByText('Ada')).not.toBeInTheDocument()
    expect(document.querySelector('.console-result')).toBeNull()
    expect(onResult).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'select',
        columns: ['id', 'name'],
        rows: [
          ['1', 'Ada'],
          ['2', null],
        ],
        rowCount: 2,
      }),
    )

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/console/query')
    expect(JSON.parse(String(init.body))).toEqual({
      sql: 'SELECT id, name FROM [customer]',
    })
  })

  it('runs a write query with no confirmation field', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse({ kind: 'write', affected: 3, durationMs: 4 }),
    )
    vi.stubGlobal('fetch', fetchMock)

    render(
      <SqlConsole
        databaseName="mendix"
        entities={entities}
        dialect="sqlserver"
        initialSql="UPDATE [customer] SET [name] = 'x'"
      />,
    )
    expect(
      screen.queryByLabelText('Confirm database name (for writes)'),
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Run query' }))

    expect(await screen.findByText(/Executed: 3 rows affected/)).toBeInTheDocument()
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({
      sql: "UPDATE [customer] SET [name] = 'x'",
    })
  })

  it('shows PostgreSQL notices returned with a DO block result', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        kind: 'write',
        affected: 0,
        durationMs: 5,
        notices: [
          'NOTICE:  short_id 776 -> table "administration$channel"',
          'WARNING:  careful\nDETAIL:  some detail',
        ],
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    render(
      <SqlConsole
        databaseName="mendix"
        entities={entities}
        dialect="postgres"
        initialSql="DO $$ BEGIN RAISE NOTICE 'hi'; END $$;"
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Run query' }))

    const messages = await screen.findByRole('status', { name: 'Database messages' })
    expect(messages).toHaveTextContent(/NOTICE:\s+short_id 776 -> table "administration\$channel"/)
    expect(messages).toHaveTextContent(/WARNING:\s+careful/)
    expect(messages).toHaveTextContent(/DETAIL:\s+some detail/)
    expect(screen.getByText(/Executed: 0 rows affected/)).toBeInTheDocument()
  })

  it('runs the query on Ctrl+Enter', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse({
        kind: 'select',
        columns: ['id'],
        rows: [['1']],
        rowCount: 1,
        truncated: false,
        durationMs: 2,
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    render(
      <SqlConsole
        databaseName="mendix"
        entities={entities}
        dialect="sqlserver"
        initialSql="SELECT id FROM [customer]"
      />,
    )

    fireEvent.keyDown(screen.getByLabelText('SQL query'), { key: 'Enter', ctrlKey: true })

    expect(await screen.findByText(/1 row in 2 ms/)).toBeInTheDocument()
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({ sql: 'SELECT id FROM [customer]' })
  })

  it('runs only the highlighted selection when text is selected', () => {
    const text = "SELECT * FROM cc$customer WHERE fullname LIKE '%a%'\nSELECT * FROM cc$address"
    const firstLineEnd = text.indexOf('\n')
    expect(runnableSql(text, { from: 0, to: firstLineEnd })).toBe(
      "SELECT * FROM cc$customer WHERE fullname LIKE '%a%'",
    )
    expect(runnableSql(text, { from: firstLineEnd + 1, to: text.length })).toBe(
      'SELECT * FROM cc$address',
    )
    // No (or whitespace-only) selection runs the whole document.
    expect(runnableSql(text, null)).toBe(text)
    expect(runnableSql(text, { from: 4, to: 4 })).toBe(text)
    expect(runnableSql(text, { from: firstLineEnd, to: firstLineEnd + 1 })).toBe(text)
  })

  it('fills in the missing cc alias before running so cc.active cannot error', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse({
        kind: 'select',
        columns: ['id'],
        rows: [['1']],
        rowCount: 1,
        truncated: false,
        durationMs: 3,
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    render(
      <SqlConsole
        databaseName="mendix"
        entities={entities}
        dialect="sqlserver"
        initialSql="SELECT * FROM cc$customer WHERE cc.active = 0"
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Run query' }))

    expect(await screen.findByText(/1 row in 3 ms/)).toBeInTheDocument()
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({
      sql: 'SELECT * FROM cc$customer cc WHERE cc.active = 0',
    })
  })

  it('places a generated external query into a fresh tab', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ kind: 'select', columns: [], rows: [], rowCount: 0, durationMs: 1 })),
    )
    localStorage.removeItem('insertmendix.sqlConsole.tabs.v1')

    render(
      <SqlConsole
        databaseName="mendix"
        entities={entities}
        dialect="sqlserver"
        initialSql="SELECT 1"
        externalQuery={{ sql: 'SELECT * FROM [parcc$idtype]', nonce: 1 }}
      />,
    )

    expect(screen.getByRole('tab', { name: 'Query 2' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    expect(screen.getByLabelText('SQL query')).toHaveTextContent('SELECT * FROM [parcc$idtype]')
    expect(screen.getByRole('tab', { name: 'Query 1' })).toBeInTheDocument()
  })

  it('accepts a dragged table anywhere in the code box, not just the text lines', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({ kind: 'select', columns: [], rows: [], rowCount: 0, durationMs: 1 }),
      ),
    )
    localStorage.removeItem('insertmendix.sqlConsole.tabs.v1')
    render(
      <SqlConsole databaseName="mendix" entities={entities} dialect="postgres" initialSql="" />,
    )

    const host = document.querySelector('.sql-editor-host')!
    const dataTransfer = {
      types: [TABLE_DRAG_TYPE],
      getData: (type: string) => (type === TABLE_DRAG_TYPE ? 'cc$customer' : ''),
    }
    fireEvent.dragOver(host, { dataTransfer })
    expect(host).toHaveClass('is-table-drop-target')

    // Drop on the wrapper itself (the empty area below the text lines has no
    // CodeMirror coordinates): still inserts the SELECT at the end.
    fireEvent.drop(host, { dataTransfer, clientX: 5, clientY: 5 })
    expect(host).not.toHaveClass('is-table-drop-target')
    expect(screen.getByLabelText('SQL query')).toHaveTextContent('SELECT * FROM cc$customer')

    fireEvent.dragOver(host, { dataTransfer })
    fireEvent.drop(host, { dataTransfer, clientX: 5, clientY: 5 })
    expect(screen.getByLabelText('SQL query')).toHaveTextContent(
      'SELECT * FROM cc$customer SELECT * FROM cc$customer',
    )
  })

  it('keeps multiple query tabs, switches between them and autosaves them', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ kind: 'select', columns: [], rows: [], rowCount: 0, durationMs: 1 })),
    )
    localStorage.removeItem('insertmendix.sqlConsole.tabs.v1')

    render(
      <SqlConsole
        databaseName="mendix"
        entities={entities}
        dialect="sqlserver"
        initialSql="SELECT * FROM cc$customer"
      />,
    )

    expect(screen.getByRole('tab', { name: 'Query 1' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    expect(screen.getByText('Auto-saved')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'New query tab' }))
    expect(screen.getByRole('tab', { name: 'Query 2' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    expect(screen.getByRole('button', { name: 'Run query' })).toBeDisabled()

    fireEvent.click(screen.getByRole('tab', { name: 'Query 1' }))
    expect(screen.getByRole('tab', { name: 'Query 1' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    expect(screen.getByRole('button', { name: 'Run query' })).toBeEnabled()

    const saved = JSON.parse(
      localStorage.getItem('insertmendix.sqlConsole.tabs.v1') ?? '{}',
    ) as {
      tabs: { title: string; sql: string }[]
      activeTabId: string
    }
    expect(saved.tabs).toHaveLength(2)
    expect(saved.tabs[0]?.sql).toContain('SELECT * FROM cc$customer')

    fireEvent.click(screen.getByRole('button', { name: 'Close Query 2' }))
    expect(screen.queryByRole('tab', { name: 'Query 2' })).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Query 1' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
  })
})

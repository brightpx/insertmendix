import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computeSqlSuggestions } from '../sqlSuggestions'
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

  it('runs a SELECT query and renders the result grid with CSV download', async () => {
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

    render(
      <SqlConsole
        databaseName="mendix"
        entities={entities}
        dialect="sqlserver"
        initialSql="SELECT id, name FROM [customer]"
      />,
    )
    expect(screen.getByLabelText('SQL query')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Run query' }))

    expect(await screen.findByText('2 rows in 5 ms')).toBeInTheDocument()
    expect(screen.getByText('Ada')).toBeInTheDocument()
    expect(screen.getByText('NULL')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Download CSV' })).toBeInTheDocument()

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/console/query')
    expect(JSON.parse(String(init.body))).toEqual({
      sql: 'SELECT id, name FROM [customer]',
    })
  })

  it('sends the confirmation database name for a write query', async () => {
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
    fireEvent.change(screen.getByLabelText('Confirm database name (for writes)'), {
      target: { value: 'mendix' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Run query' }))

    expect(await screen.findByText(/Executed: 3 rows affected/)).toBeInTheDocument()
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({
      sql: "UPDATE [customer] SET [name] = 'x'",
      confirmDatabaseName: 'mendix',
    })
  })
})

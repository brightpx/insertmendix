import { fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { AssociationMeta } from '../api/client'
import { attributeKind, type AttributeMeta, type RowDraft } from '../types'
import { RowsEditor } from './RowsEditor'

function attribute(overrides: Partial<AttributeMeta> = {}): AttributeMeta {
  return {
    name: 'Name',
    column: 'name',
    type: 0,
    length: null,
    autoNumber: false,
    sqlType: 'varchar',
    ...overrides,
  }
}

function association(overrides: Partial<AssociationMeta> = {}): AssociationMeta {
  return {
    name: 'MyModule.Customer_Order',
    storage: 1,
    table: 'customer',
    parentColumn: 'id',
    childColumn: 'customer_order',
    column: 'customer_order',
    ...overrides,
  }
}

interface HostProps {
  attributes: AttributeMeta[]
  associations?: AssociationMeta[]
  options?: Record<string, string[]>
  onRows?: (rows: RowDraft[]) => void
}

/** RowsEditor is controlled: the host keeps the rows so every edit round-trips. */
function Host({ attributes, associations, options, onRows }: HostProps) {
  const [rows, setRows] = useState<RowDraft[]>([])
  return (
    <RowsEditor
      attributes={attributes}
      associations={associations}
      options={options}
      rows={rows}
      onChange={(next) => {
        setRows(next)
        onRows?.(next)
      }}
    />
  )
}

/** The rows the component last reported. */
function lastRows(onRows: ReturnType<typeof vi.fn>): RowDraft[] {
  return onRows.mock.calls.at(-1)?.[0] as RowDraft[]
}

describe('RowsEditor', () => {
  it('adds one empty row with a fresh key', () => {
    const onRows = vi.fn()
    render(<Host attributes={[attribute()]} onRows={onRows} />)

    fireEvent.click(screen.getByRole('button', { name: 'Add row' }))

    const rows = lastRows(onRows)
    expect(rows).toHaveLength(1)
    expect(rows[0].values).toEqual({})
    expect(rows[0].key).toMatch(/^[0-9a-f-]{36}$/)
    expect(screen.getByLabelText('Name row 1')).toBeInTheDocument()
  })

  it('adds five empty rows from the bulk input, each with its own key', () => {
    const onRows = vi.fn()
    render(<Host attributes={[attribute()]} onRows={onRows} />)

    fireEvent.change(screen.getByLabelText('Empty rows to add'), { target: { value: '5' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add empty rows' }))

    const rows = lastRows(onRows)
    expect(rows).toHaveLength(5)
    expect(new Set(rows.map((row) => row.key)).size).toBe(5)
    expect(rows.every((row) => Object.keys(row.values).length === 0)).toBe(true)
    expect(screen.getByLabelText('Name row 5')).toBeInTheDocument()
  })

  it('defaults the bulk input to one and clamps it to 1..1000', () => {
    const onRows = vi.fn()
    render(<Host attributes={[attribute()]} onRows={onRows} />)

    const bulk = screen.getByLabelText('Empty rows to add')
    expect(bulk).toHaveValue(1)
    expect(bulk).toHaveAttribute('min', '1')
    expect(bulk).toHaveAttribute('max', '1000')

    fireEvent.change(bulk, { target: { value: '0' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add empty rows' }))
    expect(lastRows(onRows)).toHaveLength(1)

    fireEvent.change(bulk, { target: { value: '1001' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add empty rows' }))
    expect(lastRows(onRows)).toHaveLength(1 + 1000)
  })

  it('deletes the chosen row and keeps the others in order', () => {
    const onRows = vi.fn()
    render(<Host attributes={[attribute()]} onRows={onRows} />)

    fireEvent.click(screen.getByRole('button', { name: 'Add empty rows' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add empty rows' }))
    const before = lastRows(onRows)
    expect(before).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: 'Delete row 1' }))

    const after = lastRows(onRows)
    expect(after.map((row) => row.key)).toEqual([before[1].key])
  })

  it('reports an edited cell with the row key, without reordering or re-keying', () => {
    const onRows = vi.fn()
    render(<Host attributes={[attribute(), attribute({ name: 'Age', column: 'age', kind: 'number' })]} onRows={onRows} />)

    fireEvent.click(screen.getByRole('button', { name: 'Add empty rows' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add empty rows' }))
    const before = lastRows(onRows)

    fireEvent.change(screen.getByLabelText('Name row 2'), { target: { value: 'Alice' } })

    const after = lastRows(onRows)
    expect(after.map((row) => row.key)).toEqual(before.map((row) => row.key))
    expect(after[0].values).toEqual({})
    expect(after[1].values).toEqual({ Name: 'Alice' })
    // The rows handed in earlier are never mutated.
    expect(before[1].values).toEqual({})
  })

  it('renders the input that matches each attribute kind', () => {
    render(
      <Host
        attributes={[
          attribute({ name: 'Title' }),
          attribute({ name: 'Amount', sqlType: 'int' }),
          attribute({ name: 'Active', sqlType: 'BIT' }),
          attribute({ name: 'Start', sqlType: 'datetime2' }),
          attribute({ name: 'Colour', kind: 'enum' }),
          attribute({ name: 'Blob', sqlType: 'varbinary' }),
          attribute({ name: 'Flag', sqlType: 'int', kind: 'boolean' }),
        ]}
        options={{ Colour: ['Red', 'Green', 'Red'] }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Add row' }))

    expect(screen.getByLabelText('Title row 1')).toHaveAttribute('type', 'text')
    expect(screen.getByLabelText('Amount row 1')).toHaveAttribute('type', 'number')
    expect(screen.getByLabelText('Start row 1')).toHaveAttribute('type', 'date')
    expect(screen.getByLabelText('Active row 1').tagName).toBe('SELECT')
    // An explicit kind wins over what the SQL type would infer.
    expect(screen.getByLabelText('Flag row 1').tagName).toBe('SELECT')

    const colour = screen.getByLabelText('Colour row 1')
    expect(colour.tagName).toBe('SELECT')
    expect(within(colour).getAllByRole('option').map((option) => option.textContent)).toEqual([
      '(not set)',
      'Red',
      'Green',
    ])

    expect(screen.getByLabelText('Blob row 1')).toBeDisabled()
  })

  it('falls back to free text for an enumeration without known values', () => {
    render(<Host attributes={[attribute({ name: 'Colour', kind: 'enum' })]} />)

    fireEvent.click(screen.getByRole('button', { name: 'Add row' }))

    expect(screen.getByLabelText('Colour row 1').tagName).toBe('INPUT')
  })

  it('renders a target-id input per column-storage association and reports it separately', () => {
    const onRows = vi.fn()
    render(
      <Host
        attributes={[attribute()]}
        associations={[
          association(),
          association({
            name: 'MyModule.Order_Product',
            storage: 2,
            table: 'order_product',
            parentColumn: 'order_id',
            childColumn: 'product_id',
            column: '',
          }),
        ]}
        onRows={onRows}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Add row' }))
    fireEvent.change(screen.getByLabelText('MyModule.Customer_Order row 1'), {
      target: { value: '26740122787512798' },
    })

    expect(lastRows(onRows)[0].associations).toEqual({
      'MyModule.Customer_Order': '26740122787512798',
    })
    // Association values never mix into the attribute values.
    expect(lastRows(onRows)[0].values).toEqual({})
    // A junction association has no column on this row: a note, not an input.
    expect(screen.queryByLabelText('MyModule.Order_Product row 1')).not.toBeInTheDocument()
    expect(screen.getByText(/Junction associations are read-only/)).toHaveTextContent(
      'MyModule.Order_Product',
    )
  })

  it('reports a boolean choice as its string value', () => {
    const onRows = vi.fn()
    render(<Host attributes={[attribute({ name: 'Active', kind: 'boolean' })]} onRows={onRows} />)

    fireEvent.click(screen.getByRole('button', { name: 'Add row' }))
    fireEvent.change(screen.getByLabelText('Active row 1'), { target: { value: 'true' } })

    expect(lastRows(onRows)[0].values).toEqual({ Active: 'true' })
  })

  it('renders only one page of rows and pages through the rest', () => {
    const onRows = vi.fn()
    render(<Host attributes={[attribute()]} onRows={onRows} />)

    fireEvent.change(screen.getByLabelText('Empty rows to add'), { target: { value: '120' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add empty rows' }))

    expect(lastRows(onRows)).toHaveLength(120)
    // Only the first page (50 rows) is in the DOM.
    expect(screen.getAllByLabelText(/^Name row /)).toHaveLength(50)
    expect(screen.getByLabelText('Name row 1')).toBeInTheDocument()
    expect(screen.queryByLabelText('Name row 51')).not.toBeInTheDocument()
    expect(screen.getByText(/Rows 1–50 of 120/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByLabelText('Name row 51')).toBeInTheDocument()
    expect(screen.queryByLabelText('Name row 1')).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Name row 51'), { target: { value: 'Alice' } })
    expect(lastRows(onRows)[50].values).toEqual({ Name: 'Alice' })

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByText(/Rows 101–120 of 120/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
  })

  it('asks for an entity when there are no attributes', () => {
    render(<Host attributes={[]} />)

    expect(screen.getByText('Select an entity to edit its rows.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add row' })).not.toBeInTheDocument()
  })

  it('derives the input kind from the SQL column type, case-insensitively', () => {
    expect(attributeKind('NVARCHAR')).toBe('text')
    expect(attributeKind('character varying')).toBe('text')
    expect(attributeKind('int')).toBe('number')
    expect(attributeKind('double precision')).toBe('number')
    expect(attributeKind('bit')).toBe('boolean')
    expect(attributeKind('boolean')).toBe('boolean')
    expect(attributeKind('datetime2')).toBe('date')
    expect(attributeKind('timestamp without time zone')).toBe('date')
    expect(attributeKind('varbinary')).toBe('unsupported')
    expect(attributeKind('bytea')).toBe('unsupported')
    expect(attributeKind('')).toBe('text')
    expect(attributeKind('something-else')).toBe('text')
  })
})

import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ConnectionSidebar } from './ConnectionSidebar'

const entities = [
  { entityName: 'MyModule.Customer', tableName: 'myfirstmodule$customer', specialization: false },
  { entityName: 'MyModule.Order', tableName: 'myfirstmodule$order', specialization: false },
  {
    entityName: 'MyModule.SpecialCustomer',
    tableName: 'myfirstmodule$special_customer',
    specialization: true,
  },
]

function renderSidebar(overrides: Partial<Parameters<typeof ConnectionSidebar>[0]> = {}) {
  const props = {
    savedConnections: [],
    entities,
    selectedEntity: 'MyModule.Customer',
    onAddConnection: vi.fn(),
    onEdit: vi.fn(),
    onConnectNow: vi.fn(),
    onRemove: vi.fn(),
    onSelectEntity: vi.fn(),
    ...overrides,
  }
  render(<ConnectionSidebar {...props} />)
  return props
}

describe('ConnectionSidebar', () => {
  it('lists every table with the selected one marked and specializations disabled', () => {
    renderSidebar()

    const selected = screen.getByRole('button', { name: /MyModule\.Customer/ })
    expect(selected).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /MyModule\.Order/ })).toHaveAttribute(
      'aria-pressed',
      'false',
    )
    const special = screen.getByRole('button', { name: /MyModule\.SpecialCustomer/ })
    expect(special).toBeDisabled()
    expect(special).toHaveAttribute(
      'title',
      'MyModule.SpecialCustomer (specialization - not supported yet)',
    )
  })

  it('filters the list from the search box by entity or table name', () => {
    renderSidebar()

    fireEvent.change(screen.getByLabelText('Search tables'), { target: { value: 'order' } })
    expect(screen.getByRole('button', { name: /MyModule\.Order/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /MyModule\.Customer/ })).not.toBeInTheDocument()

    // Search matches the physical table name too.
    fireEvent.change(screen.getByLabelText('Search tables'), { target: { value: 'customer' } })
    expect(screen.getByRole('button', { name: /MyModule\.Customer/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /MyModule\.Order/ })).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Search tables'), { target: { value: 'zzz' } })
    expect(screen.getByText(/No tables match/)).toBeInTheDocument()
  })

  it('selects a table on click', () => {
    const props = renderSidebar()
    fireEvent.click(screen.getByRole('button', { name: /MyModule\.Order/ }))
    expect(props.onSelectEntity).toHaveBeenCalledWith('MyModule.Order')
  })

  it('prompts to connect when there are no tables', () => {
    renderSidebar({ entities: [] })
    expect(screen.getByText('Connect to a database to list its tables.')).toBeInTheDocument()
    expect(screen.queryByLabelText('Search tables')).not.toBeInTheDocument()
  })
})

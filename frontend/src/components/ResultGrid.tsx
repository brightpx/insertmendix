import type { ReactNode, Ref, UIEvent } from 'react'

export interface ResultGridColumn {
  name: string
  dataType?: string
  primaryKey?: boolean
}

export interface ResultGridProps {
  columns: readonly ResultGridColumn[]
  /** Cell values as strings; null renders as NULL. */
  rows: readonly (readonly (string | null)[])[]
  /** Stable key per row (defaults to the row index). */
  rowKey?: (row: readonly (string | null)[], rowIndex: number) => string | number
  /** When given, header cells become sort buttons for these columns. */
  sort?: string
  dir?: 'asc' | 'desc'
  onSort?: (column: string) => void
  /** Custom cell content (e.g. click-to-edit); replaces the plain value. */
  renderCell?: (args: {
    row: readonly (string | null)[]
    rowIndex: number
    column: ResultGridColumn
    columnIndex: number
    value: string | null
  }) => ReactNode
  /** Extra classes for a cell (e.g. editable/dirty states). */
  cellClassName?: (args: {
    row: readonly (string | null)[]
    rowIndex: number
    column: ResultGridColumn
    columnIndex: number
    value: string | null
  }) => string | undefined
  /** Extra row rendered before the data rows (the Data Browser add-row form). */
  extraRow?: ReactNode
  /** Row actions rendered in a trailing cell; the header shows "Actions". */
  renderActions?: (row: readonly (string | null)[], rowIndex: number) => ReactNode
  /** Shows a leading row-number column (1-based position in the full result). */
  rowNumbers?: boolean
  /** Absolute index of the first rendered row (windowed grids pass their
   * window start so row numbers stay continuous while scrolling). */
  rowNumberOffset?: number
  /** Double-click handler for cells (e.g. edit a reference cell). */
  onCellDoubleClick?: (args: {
    row: readonly (string | null)[]
    rowIndex: number
    column: ResultGridColumn
    columnIndex: number
    value: string | null
  }) => void
  /** Click handler for cells (e.g. click-to-edit in the Data Browser). */
  onCellClick?: (args: {
    row: readonly (string | null)[]
    rowIndex: number
    column: ResultGridColumn
    columnIndex: number
    value: string | null
  }) => void
  className?: string
  /** Ref to the horizontal scroll container (for the fixed footer scrollbar). */
  scrollRef?: Ref<HTMLDivElement>
  onScroll?: (event: UIEvent<HTMLDivElement>) => void
  /** Gives the scroll container a fixed framed height with its own scrolling. */
  framed?: boolean
  /** Rendered inside the scroll container after the table (load sentinel). */
  afterTable?: ReactNode
  /** Row key of the currently selected row (compared to `rowKey` output). */
  selectedRowKey?: string | null
  /** Clicking anywhere on a row selects it (row-level selection). */
  onRowClick?: (args: {
    row: readonly (string | null)[]
    rowIndex: number
  }) => void
}

/**
 * The one result grid shared by the Data Browser (editable, paged rows) and
 * the SQL Console (read-only query results): same table styling, NULL
 * rendering and horizontal scrolling in both places.
 */
export function ResultGrid({
  columns,
  rows,
  rowKey,
  sort,
  dir,
  onSort,
  renderCell,
  cellClassName,
  extraRow,
  renderActions,
  rowNumbers = false,
  rowNumberOffset = 0,
  onCellClick,
  onCellDoubleClick,
  className,
  scrollRef,
  onScroll,
  framed = false,
  afterTable,
  selectedRowKey,
  onRowClick,
}: ResultGridProps) {
  return (
    <div
      className={`table-scroll${framed ? ' table-scroll-framed' : ''}`}
      ref={scrollRef}
      onScroll={onScroll}
    >
      <table className={`data-table${className ? ` ${className}` : ''}`}>
        <thead>
          <tr>
            {rowNumbers && <th className="row-number">#</th>}
            {columns.map((column, columnIndex) => (
              <th key={`${column.name}-${columnIndex}`}>
                {onSort !== undefined ? (
                  <button
                    type="button"
                    className="data-sort"
                    onClick={() => onSort(column.name)}
                  >
                    <span>{column.name}</span>
                    {sort === column.name && <span>{dir === 'asc' ? ' ▲' : ' ▼'}</span>}
                  </button>
                ) : (
                  column.name
                )}
                {column.dataType !== undefined && (
                  <span className="data-type">{column.dataType}</span>
                )}
              </th>
            ))}
            {renderActions !== undefined && <th>Actions</th>}
          </tr>
        </thead>
        <tbody>
          {extraRow}
          {rows.map((row, rowIndex) => (
            <tr
              key={rowKey?.(row, rowIndex) ?? rowIndex}
              className={
                selectedRowKey != null &&
                String(rowKey?.(row, rowIndex) ?? rowIndex) === selectedRowKey
                  ? 'is-selected'
                  : undefined
              }
              onClick={onRowClick === undefined ? undefined : () => onRowClick({ row, rowIndex })}
            >
              {rowNumbers && (
                <td className="row-number">{rowNumberOffset + rowIndex + 1}</td>
              )}
              {columns.map((column, columnIndex) => {
                const value = row[columnIndex] ?? null
                return (
                  <td
                    key={`${column.name}-${columnIndex}`}
                    className={cellClassName?.({ row, rowIndex, column, columnIndex, value })}
                    title={
                      !column.primaryKey && onCellClick !== undefined
                        ? 'Double-click to edit'
                        : undefined
                    }
                    onClick={
                      onCellClick === undefined
                        ? undefined
                        : () => onCellClick({ row, rowIndex, column, columnIndex, value })
                    }
                    onDoubleClick={
                      onCellDoubleClick === undefined
                        ? undefined
                        : () =>
                            onCellDoubleClick({ row, rowIndex, column, columnIndex, value })
                    }
                  >
                    {renderCell !== undefined ? (
                      renderCell({ row, rowIndex, column, columnIndex, value })
                    ) : value === null ? (
                      <span className="cell-null">NULL</span>
                    ) : (
                      value
                    )}
                  </td>
                )
              })}
              {renderActions !== undefined && (
                <td className="data-row-actions">{renderActions(row, rowIndex)}</td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      {afterTable}
    </div>
  )
}

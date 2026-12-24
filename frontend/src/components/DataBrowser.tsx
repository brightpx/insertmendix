import { useEffect, useId, useState, type FormEvent } from 'react'
import {
  commitConsoleChanges,
  deleteConsoleRow,
  getConsoleRows,
  insertConsoleRow,
  type ConsoleRowsPage,
  type EntitySummary,
} from '../api/client'
import { Icon } from './Icon'
import { Pager } from './Pager'

export interface DataBrowserProps {
  /** The entity selected in the sidebar (or in this page's table picker). */
  entity: string
  /** All entities of the connected database. */
  entities: EntitySummary[]
  onSelectEntity: (entityName: string) => void
  /** The connected database's name; empty until connected. */
  databaseName: string
}

const PAGE_SIZE = 25

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function keyOf(data: ConsoleRowsPage, row: Record<string, string | null>): string {
  return JSON.stringify(data.primaryKeys.map((pk) => row[pk] ?? ''))
}

function keyObject(
  data: ConsoleRowsPage,
  row: Record<string, string | null>,
): Record<string, string> {
  return Object.fromEntries(data.primaryKeys.map((pk) => [pk, row[pk] ?? '']))
}

interface StagedRow {
  key: Record<string, string>
  changes: Record<string, string>
}

/**
 * The Data Browser menu: browse any table of the connected database with
 * server-side paging, search and sorting. Click an editable cell to change
 * it, stage as many cell edits as needed, then **Commit changes** applies all
 * of them in one backend transaction (or Discard changes reverts them).
 */
export function DataBrowser({ entity, entities, onSelectEntity, databaseName }: DataBrowserProps) {
  const tableSelectId = useId()
  const filterFieldId = useId()

  const [data, setData] = useState<ConsoleRowsPage | null>(null)
  const [page, setPage] = useState(1)
  const [sort, setSort] = useState('')
  const [dir, setDir] = useState<'asc' | 'desc'>('asc')
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [commitNotice, setCommitNotice] = useState('')

  // Cell edits accumulate until Commit changes is pressed.
  const [staged, setStaged] = useState<Record<string, StagedRow>>({})
  const [activeCell, setActiveCell] = useState<{ rowKey: string; column: string } | null>(null)
  const [adding, setAdding] = useState(false)
  const [newRow, setNewRow] = useState<Record<string, string>>({})
  const [pendingDelete, setPendingDelete] = useState<string | null>(null)

  useEffect(() => {
    if (entity === '' || databaseName === '') return
    let cancelled = false
    getConsoleRows(entity, {
      page,
      pageSize: PAGE_SIZE,
      ...(sort === '' ? {} : { sort, dir }),
      ...(search === '' ? {} : { search }),
    })
      .then((next) => {
        if (cancelled) return
        setData(next)
        setError('')
        if (next.page !== page) setPage(next.page)
      })
      .catch((loadError: unknown) => {
        if (cancelled) return
        setData(null)
        setError(errorMessage(loadError))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [entity, databaseName, page, sort, dir, search, reloadKey])

  const busy =
    loading || (data === null && entity !== '' && databaseName !== '' && error === '')

  function beginChange() {
    setLoading(true)
    setError('')
    setCommitNotice('')
  }

  function changePage(nextPage: number) {
    beginChange()
    setPage(nextPage)
  }

  function reload() {
    beginChange()
    setReloadKey((value) => value + 1)
  }

  function handleSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    beginChange()
    setPage(1)
    setSearch(searchInput.trim())
  }

  function clearSearch() {
    beginChange()
    setSearchInput('')
    setSearch('')
    setPage(1)
  }

  function toggleSort(column: string) {
    beginChange()
    if (sort === column) {
      setDir(dir === 'asc' ? 'desc' : 'asc')
    } else {
      setSort(column)
      setDir('asc')
    }
    setPage(1)
  }

  function startCell(row: Record<string, string | null>, column: { name: string; primaryKey: boolean }) {
    if (data === null || column.primaryKey || adding || saving) return
    if (data.primaryKeys.length === 0) return
    setActiveCell({ rowKey: keyOf(data, row), column: column.name })
    setPendingDelete(null)
    setError('')
    setCommitNotice('')
  }

  function updateCell(
    row: Record<string, string | null>,
    columnName: string,
    value: string,
  ) {
    if (data === null) return
    const rowKey = keyOf(data, row)
    setStaged((current) => {
      const existing = current[rowKey] ?? { key: keyObject(data, row), changes: {} }
      const changes = { ...existing.changes }
      const original = row[columnName] ?? ''
      if (value === original) delete changes[columnName]
      else changes[columnName] = value
      const next = { ...current }
      if (Object.keys(changes).length === 0) delete next[rowKey]
      else next[rowKey] = { key: existing.key, changes }
      return next
    })
    setCommitNotice('')
  }

  function revertCell(row: Record<string, string | null>, columnName: string) {
    if (data === null) return
    const rowKey = keyOf(data, row)
    setStaged((current) => {
      const existing = current[rowKey]
      if (existing === undefined) return current
      const changes = { ...existing.changes }
      delete changes[columnName]
      const next = { ...current }
      if (Object.keys(changes).length === 0) delete next[rowKey]
      else next[rowKey] = { key: existing.key, changes }
      return next
    })
    setActiveCell(null)
  }

  const stagedRows = Object.values(staged)
  const stagedCount = stagedRows.reduce((total, entry) => total + Object.keys(entry.changes).length, 0)

  async function commitChanges() {
    if (stagedRows.length === 0) return
    setSaving(true)
    setError('')
    setCommitNotice('')
    try {
      const result = await commitConsoleChanges(
        entity,
        stagedRows.map((entry) => ({ key: entry.key, changes: entry.changes })),
      )
      setStaged({})
      setActiveCell(null)
      reload()
      setCommitNotice(
        `Committed ${result.cells} cell ${result.cells === 1 ? 'change' : 'changes'} across ${result.updated} ${result.updated === 1 ? 'row' : 'rows'}.`,
      )
    } catch (commitError) {
      setError(errorMessage(commitError))
    } finally {
      setSaving(false)
    }
  }

  function discardChanges() {
    setStaged({})
    setActiveCell(null)
    setCommitNotice('')
    setError('')
  }

  async function insertRow() {
    setSaving(true)
    setError('')
    try {
      await insertConsoleRow(entity, newRow)
      setAdding(false)
      setNewRow({})
      setPage(1)
      reload()
    } catch (insertError) {
      setError(errorMessage(insertError))
    } finally {
      setSaving(false)
    }
  }

  async function confirmDelete(row: Record<string, string | null>) {
    if (data === null) return
    setSaving(true)
    setError('')
    try {
      await deleteConsoleRow(entity, keyObject(data, row))
      setPendingDelete(null)
      setActiveCell(null)
      const rowKey = keyOf(data, row)
      setStaged((current) => {
        if (!(rowKey in current)) return current
        const next = { ...current }
        delete next[rowKey]
        return next
      })
      reload()
    } catch (deleteError) {
      setError(errorMessage(deleteError))
    } finally {
      setSaving(false)
    }
  }

  if (databaseName === '') {
    return (
      <section className="panel data-browser">
        <h2>Data Browser</h2>
        <p className="insert-hint">Connect to a database first.</p>
      </section>
    )
  }

  const editable = data !== null && data.primaryKeys.length > 0
  const pageStart = data === null ? 0 : (data.page - 1) * data.pageSize

  return (
    <section className="panel data-browser">
      <h2>Data Browser</h2>
      <p className="insert-hint">
        Click a cell to edit it, then press <strong>Commit changes</strong> to save all edits in
        one transaction.
      </p>

      <div className="data-toolbar">
        <div className="form-field data-table-picker">
          <label htmlFor={tableSelectId}>Table</label>
          <select
            id={tableSelectId}
            value={entity}
            onChange={(event) => onSelectEntity(event.target.value)}
          >
            <option value="">Select a table</option>
            {entities.map((entry) => (
              <option key={entry.entityName} value={entry.entityName} disabled={entry.specialization}>
                {entry.entityName}
              </option>
            ))}
          </select>
        </div>

        <form className="data-search" onSubmit={handleSearch}>
          <div className="form-field">
            <label htmlFor={filterFieldId}>Filter rows</label>
            <input
              id={filterFieldId}
              value={searchInput}
              placeholder="Search any column..."
              onChange={(event) => setSearchInput(event.target.value)}
            />
          </div>
          <button type="submit" disabled={busy}>
            <Icon name="search" />
            Search
          </button>
          <button
            type="button"
            onClick={clearSearch}
            disabled={busy || (search === '' && searchInput === '')}
          >
            <Icon name="x" />
            Clear
          </button>
        </form>

        <div className="data-actions">
          <button
            type="button"
            onClick={() => {
              setAdding(true)
              setActiveCell(null)
              setPendingDelete(null)
              setNewRow({})
            }}
            disabled={data === null || !editable || saving || busy}
          >
            <Icon name="plus" />
            Add row
          </button>
          <button
            type="button"
            onClick={() => void commitChanges()}
            disabled={stagedCount === 0 || saving || busy}
          >
            <Icon name="check" />
            Commit changes
          </button>
          <button
            type="button"
            onClick={discardChanges}
            disabled={stagedCount === 0 || saving || busy}
          >
            <Icon name="undo" />
            Discard changes
          </button>
          <button type="button" onClick={reload} disabled={busy}>
            <Icon name="refresh" />
            Refresh
          </button>
        </div>
      </div>

      {stagedCount > 0 && (
        <p className="insert-hint">
          {stagedCount} unsaved cell {stagedCount === 1 ? 'change' : 'changes'} pending.
        </p>
      )}
      {busy && <p className="insert-hint">Loading rows...</p>}
      {error !== '' && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}
      {commitNotice !== '' && (
        <p className="result-message" role="status">
          {commitNotice}
        </p>
      )}

      {entity === '' ? (
        <p className="insert-hint">Select a table to browse its data.</p>
      ) : data === null ? null : (
        <>
          <p className="insert-hint">
            {data.entity} · table {data.table} · {data.total}{' '}
            {data.total === 1 ? 'row' : 'rows'}
            {data.primaryKeys.length === 0 && ' · no primary key (read-only)'}
          </p>

          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  {data.columns.map((column) => (
                    <th key={column.name}>
                      <button
                        type="button"
                        className="data-sort"
                        onClick={() => toggleSort(column.name)}
                      >
                        <span>{column.name}</span>
                        {sort === column.name && <span>{dir === 'asc' ? ' ▲' : ' ▼'}</span>}
                      </button>
                      <span className="data-type">{column.dataType}</span>
                    </th>
                  ))}
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {adding && (
                  <tr className="data-new-row">
                    {data.columns.map((column) => (
                      <td key={column.name}>
                        <input
                          aria-label={`${column.name} new row`}
                          value={newRow[column.name] ?? ''}
                          onChange={(event) =>
                            setNewRow((current) => ({
                              ...current,
                              [column.name]: event.target.value,
                            }))
                          }
                        />
                      </td>
                    ))}
                    <td className="data-row-actions">
                      <button type="button" onClick={() => void insertRow()} disabled={saving}>
                        <Icon name="save" />
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setAdding(false)
                          setNewRow({})
                        }}
                        disabled={saving}
                      >
                        <Icon name="x" />
                        Cancel
                      </button>
                    </td>
                  </tr>
                )}

                {data.rows.map((row, rowIndex) => {
                  const rowKey = keyOf(data, row)
                  const rowNumber = pageStart + rowIndex + 1
                  const rowChanges = staged[rowKey]?.changes ?? {}
                  return (
                    <tr key={rowKey}>
                      {data.columns.map((column) => {
                        const isActive =
                          activeCell?.rowKey === rowKey && activeCell.column === column.name
                        const hasStaged = Object.prototype.hasOwnProperty.call(
                          rowChanges,
                          column.name,
                        )
                        const display = hasStaged ? rowChanges[column.name] : row[column.name]
                        const className = [
                          'data-cell',
                          column.primaryKey || !editable ? 'is-readonly' : 'is-editable',
                          hasStaged ? 'is-dirty' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')
                        return (
                          <td
                            key={column.name}
                            className={className}
                            onClick={() => startCell(row, column)}
                            title={column.primaryKey ? undefined : 'Click to edit'}
                          >
                            {isActive ? (
                              <input
                                autoFocus
                                aria-label={`${column.name} row ${rowNumber}`}
                                value={display ?? ''}
                                onChange={(event) =>
                                  updateCell(row, column.name, event.target.value)
                                }
                                onBlur={() => setActiveCell(null)}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter') setActiveCell(null)
                                  if (event.key === 'Escape') {
                                    event.preventDefault()
                                    revertCell(row, column.name)
                                  }
                                }}
                              />
                            ) : display === null || display === undefined ? (
                              <span className="cell-null">NULL</span>
                            ) : (
                              display
                            )}
                          </td>
                        )
                      })}
                      <td className="data-row-actions">
                        {pendingDelete === rowKey ? (
                          <>
                            <button
                              type="button"
                              onClick={() => void confirmDelete(row)}
                              disabled={saving}
                            >
                              <Icon name="trash" />
                              Confirm delete
                            </button>
                            <button
                              type="button"
                              onClick={() => setPendingDelete(null)}
                              disabled={saving}
                            >
                              <Icon name="x" />
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setPendingDelete(rowKey)}
                            disabled={!editable || saving || adding}
                          >
                            <Icon name="trash" />
                            Delete
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          {data.rows.length === 0 && !adding && <p className="insert-hint">No rows found.</p>}

          <Pager
            page={data.page}
            pageSize={data.pageSize}
            total={data.total}
            onPageChange={changePage}
            itemLabel="Rows"
            label="Data rows pages"
          />
        </>
      )}
    </section>
  )
}

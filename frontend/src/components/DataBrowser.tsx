import { useEffect, useId, useState, type FormEvent } from 'react'
import {
  commitConsoleChanges,
  deleteConsoleRow,
  getConsoleRows,
  insertConsoleRow,
  type ConsoleQueryResult,
  type ConsoleRowsPage,
  type EntitySummary,
} from '../api/client'
import { paginate } from '../pagination'
import { BusyButton } from './BusyButton'
import { Icon } from './Icon'
import { ResultGrid } from './ResultGrid'
import { Pager } from './Pager'

export interface DataBrowserProps {
  /** The entity selected in the sidebar (or in this page's table picker). */
  entity: string
  /** All entities of the connected database. */
  entities: EntitySummary[]
  onSelectEntity: (entityName: string) => void
  /** The connected database's name; empty until connected. */
  databaseName: string
  /** A SELECT result from the SQL Console, shown in this grid instead of the browse rows. */
  queryResult?: ConsoleQueryResult | null
  /** Returns the grid to browsing the selected table. */
  onClearQueryResult?: () => void
}

function csvCell(value: string | null): string {
  if (value === null) return ''
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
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
export function DataBrowser({
  entity,
  entities,
  onSelectEntity,
  databaseName,
  queryResult = null,
  onClearQueryResult,
}: DataBrowserProps) {
  const tableSelectId = useId()
  const filterFieldId = useId()

  const [data, setData] = useState<ConsoleRowsPage | null>(null)
  const [page, setPage] = useState(1)
  const [queryPage, setQueryPage] = useState(1)

  // A new console result starts on its first page.
  useEffect(() => {
    setQueryPage(1)
  }, [queryResult])
  const [sort, setSort] = useState('')
  const [dir, setDir] = useState<'asc' | 'desc'>('asc')
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [exporting, setExporting] = useState<'csv' | 'xlsx' | ''>('')
  const [exportProgress, setExportProgress] = useState({ value: 0, max: 1 })
  const [exportNotice, setExportNotice] = useState('')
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

  function startCell(row: Record<string, string | null>, column: { name: string; primaryKey?: boolean }) {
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

  /** Fetches every row matching the current search/sort, page by page. */
  async function fetchAllExportRows(): Promise<{
    columns: string[]
    rows: (string | null)[][]
    total: number
  }> {
    if (data === null) return { columns: [], rows: [], total: 0 }
    const columns = data.columns.map((column) => column.name)
    const rows: (string | null)[][] = []
    let fetched = 0
    let total = data.total
    setExportProgress({ value: 0, max: Math.max(total, 1) })
    for (let nextPage = 1; ; nextPage += 1) {
      const pageData = await getConsoleRows(entity, {
        page: nextPage,
        pageSize: 200,
        ...(sort === '' ? {} : { sort, dir }),
        ...(search === '' ? {} : { search }),
      })
      total = pageData.total
      for (const row of pageData.rows) {
        rows.push(columns.map((name) => row[name] ?? null))
      }
      fetched += pageData.rows.length
      setExportProgress({ value: fetched, max: Math.max(total, 1) })
      if (fetched >= total || pageData.rows.length === 0) break
    }
    return { columns, rows, total }
  }

  /**
   * Exports the current view (search/sort applied) to CSV or Excel with
   * SheetJS, loaded lazily so the main bundle stays small.
   */
  async function handleExport(kind: 'csv' | 'xlsx') {
    if (data === null) return
    setExporting(kind)
    setError('')
    setExportNotice('')
    try {
      const { columns, rows, total } = await fetchAllExportRows()
      const XLSX = await import('xlsx')
      const worksheet = XLSX.utils.aoa_to_sheet([columns, ...rows])
      const workbook = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Data')
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
      const filename = `${data.table}-${stamp}.${kind}`
      if (kind === 'csv') {
        const csv = `\uFEFF${XLSX.utils.sheet_to_csv(worksheet)}`
        downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), filename)
      } else {
        const bytes = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer
        downloadBlob(
          new Blob([bytes], {
            type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          }),
          filename,
        )
      }
      setExportNotice(`Exported ${total} ${total === 1 ? 'row' : 'rows'} to ${filename}.`)
    } catch (exportError) {
      setError(errorMessage(exportError))
    } finally {
      setExporting('')
    }
  }

  function downloadBlob(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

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

  // A SELECT result from the SQL Console replaces the browse grid below.
  const queryMode = queryResult?.kind === 'select'
  const queryRows = queryMode ? (queryResult.rows ?? []) : []
  const queryInfo = queryMode ? paginate(queryRows, queryPage, PAGE_SIZE) : null
  const queryCsvHref =
    queryMode && queryResult.columns !== undefined
      ? `data:text/csv;charset=utf-8,${encodeURIComponent(
          `\uFEFF${[
            queryResult.columns.map(csvCell).join(','),
            ...queryRows.map((row) => row.map(csvCell).join(',')),
          ].join('\r\n')}`,
        )}`
      : ''

  return (
    <section className="panel data-browser">
      <h2>Data Browser</h2>
      <p className="insert-hint">
        {queryMode ? (
          <>
            SQL query result below (read-only). Press <strong>Back to browse</strong> to return
            to editing the selected table.
          </>
        ) : (
          <>
            Click a cell to edit it, then press <strong>Commit changes</strong> to save all edits
            in one transaction.
          </>
        )}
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
          <button type="submit" disabled={busy || queryMode}>
            <Icon name="search" />
            Search
          </button>
          <button
            type="button"
            onClick={clearSearch}
            disabled={busy || queryMode || (search === '' && searchInput === '')}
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
            disabled={data === null || !editable || saving || busy || queryMode}
          >
            <Icon name="plus" />
            Add row
          </button>
          <button
            type="button"
            onClick={() => void commitChanges()}
            disabled={stagedCount === 0 || saving || busy || queryMode}
          >
            <Icon name="check" />
            Commit changes
          </button>
          <button
            type="button"
            onClick={discardChanges}
            disabled={stagedCount === 0 || saving || busy || queryMode}
          >
            <Icon name="undo" />
            Discard changes
          </button>
          <button type="button" onClick={reload} disabled={busy || queryMode}>
            <Icon name="refresh" />
            Refresh
          </button>
          <BusyButton
            type="button"
            onClick={() => void handleExport('csv')}
            disabled={data === null || exporting !== '' || queryMode}
            busy={exporting === 'csv'}
            progress={exportProgress}
            progressLabel="Export CSV progress"
          >
            <Icon name="download" />
            {exporting === 'csv' ? 'Exporting...' : 'Export CSV'}
          </BusyButton>
          <BusyButton
            type="button"
            onClick={() => void handleExport('xlsx')}
            disabled={data === null || exporting !== '' || queryMode}
            busy={exporting === 'xlsx'}
            progress={exportProgress}
            progressLabel="Export Excel progress"
          >
            <Icon name="table" />
            {exporting === 'xlsx' ? 'Exporting...' : 'Export Excel'}
          </BusyButton>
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
      {exportNotice !== '' && (
        <p className="result-message" role="status">
          {exportNotice}
        </p>
      )}

      {queryMode && queryInfo !== null ? (
        <>
          <div className="data-query-actions">
            <p className="insert-hint">
              Query result · {queryResult.rowCount ?? queryRows.length}{' '}
              {(queryResult.rowCount ?? queryRows.length) === 1 ? 'row' : 'rows'} ·{' '}
              {queryResult.durationMs} ms
              {queryResult.truncated === true && ' (showing the first 1,000 rows)'}
            </p>
            <button type="button" onClick={() => onClearQueryResult?.()}>
              <Icon name="undo" />
              Back to browse
            </button>
            <a className="download-link" href={queryCsvHref} download="query-result.csv">
              Download CSV
            </a>
          </div>
          <ResultGrid
            className="console-result"
            columns={(queryResult.columns ?? []).map((name) => ({ name }))}
            rows={queryInfo.items}
          />
          <Pager
            page={queryInfo.page}
            pageSize={PAGE_SIZE}
            total={queryInfo.total}
            onPageChange={setQueryPage}
            itemLabel="Rows"
            label="Query result pages"
          />
        </>
      ) : entity === '' ? (
        <p className="insert-hint">Select a table to browse its data.</p>
      ) : data === null ? null : (
        <>
          <p className="insert-hint">
            {data.entity} · table {data.table} · {data.total}{' '}
            {data.total === 1 ? 'row' : 'rows'}
            {data.primaryKeys.length === 0 && ' · no primary key (read-only)'}
          </p>

          <ResultGrid
            columns={data.columns}
            rows={data.rows.map((row) =>
              data.columns.map((column) => row[column.name] ?? null),
            )}
            rowKey={(_row, rowIndex) => keyOf(data, data.rows[rowIndex]!)}
            sort={sort}
            dir={dir}
            onSort={toggleSort}
            cellClassName={({ rowIndex, column }) => {
              const row = data.rows[rowIndex]!
              const rowKey = keyOf(data, row)
              const hasStaged = Object.prototype.hasOwnProperty.call(
                staged[rowKey]?.changes ?? {},
                column.name,
              )
              return [
                'data-cell',
                column.primaryKey || !editable ? 'is-readonly' : 'is-editable',
                hasStaged ? 'is-dirty' : '',
              ]
                .filter(Boolean)
                .join(' ')
            }}
            onCellClick={({ rowIndex, column }) =>
              startCell(data.rows[rowIndex]!, column)
            }
            renderCell={({ rowIndex, column }) => {
              const row = data.rows[rowIndex]!
              const rowKey = keyOf(data, row)
              const rowNumber = pageStart + rowIndex + 1
              const rowChanges = staged[rowKey]?.changes ?? {}
              const hasStaged = Object.prototype.hasOwnProperty.call(
                rowChanges,
                column.name,
              )
              const display = hasStaged ? rowChanges[column.name] : row[column.name]
              const isActive =
                activeCell?.rowKey === rowKey && activeCell.column === column.name
              if (isActive) {
                return (
                  <input
                    autoFocus
                    aria-label={`${column.name} row ${rowNumber}`}
                    value={display ?? ''}
                    onChange={(event) => updateCell(row, column.name, event.target.value)}
                    onBlur={() => setActiveCell(null)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') setActiveCell(null)
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        revertCell(row, column.name)
                      }
                    }}
                  />
                )
              }
              return display === null || display === undefined ? (
                <span className="cell-null">NULL</span>
              ) : (
                display
              )
            }}
            extraRow={
              adding ? (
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
              ) : undefined
            }
            renderActions={(_row, rowIndex) => {
              const row = data.rows[rowIndex]!
              const rowKey = keyOf(data, row)
              return pendingDelete === rowKey ? (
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
              )
            }}
          />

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

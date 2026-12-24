import { useEffect, useId, useRef, useState, type FormEvent, type UIEvent } from 'react'
import {
  commitConsoleChanges,
  deleteConsoleRow,
  getConsoleRows,
  getConsoleTable,
  insertConsoleRow,
  type ConsoleQueryResult,
  type ConsoleRowsPage,
  type ConsoleTable,
  type EntitySummary,
} from '../api/client'
import { BusyButton } from './BusyButton'
import { Icon } from './Icon'
import { ResultGrid } from './ResultGrid'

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

const PAGE_SIZE = 20
const QUERY_BATCH = 20

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function rowValue(row: Record<string, string | null>, name: string): string | null {
  if (name in row) return row[name] ?? null
  const actual = Object.keys(row).find((key) => key.toLowerCase() === name.toLowerCase())
  return actual === undefined ? null : (row[actual] ?? null)
}

function keyOfPk(primaryKeys: readonly string[], row: Record<string, string | null>): string {
  return JSON.stringify(primaryKeys.map((pk) => rowValue(row, pk) ?? ''))
}

function keyObjectPk(
  primaryKeys: readonly string[],
  row: Record<string, string | null>,
): Record<string, string> {
  return Object.fromEntries(primaryKeys.map((pk) => [pk, rowValue(row, pk) ?? '']))
}

/** Turns a query result row (array form) into a column-name record. */
function recordFromColumns(
  columns: readonly string[],
  row: readonly (string | null)[],
): Record<string, string | null> {
  return Object.fromEntries(columns.map((name, index) => [name, row[index] ?? null]))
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
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const tableScrollRef = useRef<HTMLDivElement | null>(null)
  const footerScrollRef = useRef<HTMLDivElement | null>(null)
  const [tableScrollWidth, setTableScrollWidth] = useState(0)

  // A SELECT result from the console replaces the browse grid; its rows are
  // kept locally so committed cell edits can be applied in place.
  const queryMode = queryResult?.kind === 'select'
  const queryEntity = queryMode ? queryResult.entity : undefined
  const [queryRowsLocal, setQueryRowsLocal] = useState<(string | null)[][]>([])
  const [queryVisibleCount, setQueryVisibleCount] = useState(QUERY_BATCH)
  const [queryTable, setQueryTable] = useState<ConsoleTable | null>(null)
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

  // A new console result starts from its first rows with no staged edits.
  useEffect(() => {
    setQueryVisibleCount(QUERY_BATCH)
    setQueryRowsLocal(
      queryResult?.kind === 'select' ? (queryResult.rows ?? []).map((row) => [...row]) : [],
    )
    setQueryTable(null)
    setStaged({})
    setActiveCell(null)
    setPendingDelete(null)
  }, [queryResult])

  // The queried table's metadata (primary key, types) makes its result rows
  // editable exactly like browsed rows when the PK column is in the result.
  useEffect(() => {
    if (!queryMode || queryEntity === undefined || databaseName === '') return
    let cancelled = false
    getConsoleTable(queryEntity)
      .then((table) => {
        if (!cancelled) setQueryTable(table)
      })
      .catch(() => {
        if (!cancelled) setQueryTable(null)
      })
    return () => {
      cancelled = true
    }
  }, [queryMode, queryEntity, databaseName])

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
        // Pages past the first append (infinite scroll); page 1 replaces.
        setData((previous) => {
          if (next.page === 1 || previous === null || previous.entity !== next.entity) {
            return next
          }
          const seen = new Set(
            previous.rows.map((row) => keyOfPk(next.primaryKeys, row)),
          )
          const appended = next.rows.filter(
            (row) => !seen.has(keyOfPk(next.primaryKeys, row)),
          )
          return { ...next, rows: [...previous.rows, ...appended] }
        })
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

  function reload() {
    beginChange()
    setPage(1)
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

  // Keep the table width (for the footer scrollbar spacer) current.
  useEffect(() => {
    let raf = 0
    const sync = () => {
      const el = tableScrollRef.current
      if (el !== null) setTableScrollWidth(el.scrollWidth)
    }
    raf = requestAnimationFrame(sync)
    window.addEventListener('resize', sync)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', sync)
    }
  }, [data, queryRowsLocal.length, queryMode, queryResult])

  function handleTableScroll(event: UIEvent<HTMLDivElement>) {
    const el = event.currentTarget
    setTableScrollWidth(el.scrollWidth)
    const footer = footerScrollRef.current
    if (footer !== null && footer.scrollLeft !== el.scrollLeft) {
      footer.scrollLeft = el.scrollLeft
    }
  }

  function handleFooterScroll(event: UIEvent<HTMLDivElement>) {
    const el = tableScrollRef.current
    if (el !== null && el.scrollLeft !== event.currentTarget.scrollLeft) {
      el.scrollLeft = event.currentTarget.scrollLeft
    }
  }

  function startCell(
    row: Record<string, string | null>,
    column: { name: string; primaryKey?: boolean },
    primaryKeys: readonly string[],
  ) {
    if (column.primaryKey || adding || saving) return
    if (primaryKeys.length === 0) return
    setActiveCell({ rowKey: keyOfPk(primaryKeys, row), column: column.name })
    setPendingDelete(null)
    setError('')
    setCommitNotice('')
  }

  function updateCell(
    row: Record<string, string | null>,
    columnName: string,
    value: string,
    primaryKeys: readonly string[],
  ) {
    const rowKey = keyOfPk(primaryKeys, row)
    setStaged((current) => {
      const existing = current[rowKey] ?? { key: keyObjectPk(primaryKeys, row), changes: {} }
      const changes = { ...existing.changes }
      const original = rowValue(row, columnName) ?? ''
      if (value === original) delete changes[columnName]
      else changes[columnName] = value
      const next = { ...current }
      if (Object.keys(changes).length === 0) delete next[rowKey]
      else next[rowKey] = { key: existing.key, changes }
      return next
    })
    setCommitNotice('')
  }

  function revertCell(
    row: Record<string, string | null>,
    columnName: string,
    primaryKeys: readonly string[],
  ) {
    const rowKey = keyOfPk(primaryKeys, row)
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
    // In query mode the edits belong to the queried table, not the browsed one.
    const activeEntity = queryMode && queryTable !== null ? queryTable.entity : entity
    const pending = stagedRows
    setSaving(true)
    setError('')
    setCommitNotice('')
    try {
      const result = await commitConsoleChanges(
        activeEntity,
        pending.map((entry) => ({ key: entry.key, changes: entry.changes })),
      )
      setStaged({})
      setActiveCell(null)
      if (queryMode && queryTable !== null) {
        // Apply the committed values to the local query rows in place.
        const queryColumns = queryResult.columns ?? []
        const pendingByKey = new Map(
          pending.map((entry) => [
            keyOfPk(queryTable.primaryKeys, entry.key),
            entry.changes,
          ]),
        )
        setQueryRowsLocal((rows) =>
          rows.map((row) => {
            const record = recordFromColumns(queryColumns, row)
            const changes = pendingByKey.get(keyOfPk(queryTable.primaryKeys, record))
            if (changes === undefined) return row
            const nextRow = [...row]
            for (const [columnName, value] of Object.entries(changes)) {
              const index = queryColumns.findIndex(
                (name) => name.toLowerCase() === columnName.toLowerCase(),
              )
              if (index >= 0) nextRow[index] = value
            }
            return nextRow
          }),
        )
      } else {
        reload()
      }
      setCommitNotice(
        `Committed ${result.cells} cell ${result.cells === 1 ? 'change' : 'changes'} across ${result.updated} ${result.updated === 1 ? 'row' : 'rows'}.`,
      )
    } catch (commitError) {
      setError(errorMessage(commitError))
    } finally {
      setSaving(false)
    }
  }

  /** Deletes a row shown from a query result, from the queried table. */
  async function confirmDeleteQuery(row: Record<string, string | null>) {
    if (queryTable === null) return
    const rowKey = keyOfPk(queryTable.primaryKeys, row)
    setSaving(true)
    setError('')
    try {
      await deleteConsoleRow(queryTable.entity, keyObjectPk(queryTable.primaryKeys, row))
      setPendingDelete(null)
      setActiveCell(null)
      setQueryRowsLocal((rows) =>
        rows.filter(
          (entry) =>
            keyOfPk(
              queryTable.primaryKeys,
              recordFromColumns(queryResult?.columns ?? [], entry),
            ) !== rowKey,
        ),
      )
      setStaged((current) => {
        if (!(rowKey in current)) return current
        const next = { ...current }
        delete next[rowKey]
        return next
      })
    } catch (deleteError) {
      setError(errorMessage(deleteError))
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
      await deleteConsoleRow(entity, keyObjectPk(data.primaryKeys, row))
      setPendingDelete(null)
      setActiveCell(null)
      const rowKey = keyOfPk(data.primaryKeys, row)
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

  // Infinite scroll: when the sentinel after the grid enters the viewport,
  // load the next batch (next server page, or the next slice of query rows).
  useEffect(() => {
    const sentinel = sentinelRef.current
    if (sentinel === null || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        if (queryMode) {
          if (queryVisibleCount < queryRowsLocal.length) {
            setQueryVisibleCount((count) =>
              Math.min(count + QUERY_BATCH, queryRowsLocal.length),
            )
          }
        } else if (data !== null && !loading && data.rows.length < data.total) {
          setLoading(true)
          setPage((current) => current + 1)
        }
      },
      { rootMargin: '200px' },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [queryMode, queryVisibleCount, queryRowsLocal.length, data, loading])

  if (databaseName === '') {
    return (
      <section className="panel data-browser">
        <h2>Data Browser</h2>
        <p className="insert-hint">Connect to a database first.</p>
      </section>
    )
  }

  const editable = data !== null && data.primaryKeys.length > 0

  // A SELECT result from the SQL Console replaces the browse grid below,
  // edited against the queried table's own metadata when it has one.
  const queryColumnsRaw = queryMode ? (queryResult.columns ?? []) : []
  const queryMetaByName = new Map(
    (queryTable?.columns ?? []).map((column) => [column.name.toLowerCase(), column]),
  )
  const queryGridColumns = queryColumnsRaw.map((name) => {
    const meta = queryMetaByName.get(name.toLowerCase())
    return {
      name,
      dataType: meta?.dataType,
      primaryKey: meta?.primaryKey ?? false,
    }
  })
  const queryPrimaryKeys = queryTable?.primaryKeys ?? []
  const queryEditable =
    queryMode &&
    queryTable !== null &&
    queryPrimaryKeys.length > 0 &&
    queryPrimaryKeys.every((pk) =>
      queryColumnsRaw.some((name) => name.toLowerCase() === pk.toLowerCase()),
    )
  const visibleQueryRows = queryRowsLocal.slice(0, queryVisibleCount)
  const queryCsvHref =
    queryMode && queryResult.columns !== undefined
      ? `data:text/csv;charset=utf-8,${encodeURIComponent(
          `\uFEFF${[
            queryResult.columns.map(csvCell).join(','),
            ...queryRowsLocal.map((row) => row.map(csvCell).join(',')),
          ].join('\r\n')}`,
        )}`
      : ''

  // The footer is rendered outside the transformed .panel section below:
  // a transformed ancestor would make position:fixed anchor to the panel
  // instead of the viewport, so it would scroll away with the rows.
  return (
    <>
    <section className="panel data-browser">
      <h2>Data Browser</h2>
      <p className="insert-hint">
        {queryMode ? (
          queryEditable ? (
            <>
              SQL query result below — click a cell to edit it, then press{' '}
              <strong>Commit changes</strong>. Press <strong>Back to browse</strong> to return to
              the selected table.
            </>
          ) : (
            <>
              SQL query result below (read-only; this result has no editable primary key). Press{' '}
              <strong>Back to browse</strong> to return to editing the selected table.
            </>
          )
        ) : (
          <>
            Click a cell to edit it, then press <strong>Commit changes</strong> to save all edits
            in one transaction.
          </>
        )}
      </p>

      <div className="data-toolbar">
        {!queryMode && (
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
        )}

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

      {queryMode ? (
        <>
          <div className="data-query-actions">
            <p className="insert-hint">
              Query result
              {queryTable !== null && ` · ${queryTable.entity} · table ${queryTable.table}`}
              {queryTable === null &&
                queryResult.entity !== undefined &&
                ` · ${queryResult.entity}`}
              {' · '}
              {queryResult.rowCount ?? queryRowsLocal.length}{' '}
              {(queryResult.rowCount ?? queryRowsLocal.length) === 1 ? 'row' : 'rows'} ·{' '}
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
            rowNumbers
            scrollRef={tableScrollRef}
            onScroll={handleTableScroll}
            className="console-result"
            columns={queryGridColumns}
            rows={visibleQueryRows}
            rowKey={
              queryEditable
                ? (_row, rowIndex) =>
                    keyOfPk(
                      queryPrimaryKeys,
                      recordFromColumns(queryColumnsRaw, visibleQueryRows[rowIndex]!),
                    )
                : undefined
            }
            cellClassName={({ rowIndex, column }) => {
              const record = recordFromColumns(
                queryColumnsRaw,
                visibleQueryRows[rowIndex]!,
              )
              const rowKey = keyOfPk(queryPrimaryKeys, record)
              const hasStaged = Object.prototype.hasOwnProperty.call(
                staged[rowKey]?.changes ?? {},
                column.name,
              )
              return [
                'data-cell',
                column.primaryKey || !queryEditable ? 'is-readonly' : 'is-editable',
                hasStaged ? 'is-dirty' : '',
              ]
                .filter(Boolean)
                .join(' ')
            }}
            onCellClick={
              queryEditable
                ? ({ rowIndex, column }) =>
                    startCell(
                      recordFromColumns(queryColumnsRaw, visibleQueryRows[rowIndex]!),
                      column,
                      queryPrimaryKeys,
                    )
                : undefined
            }
            renderCell={({ rowIndex, column }) => {
              const record = recordFromColumns(
                queryColumnsRaw,
                visibleQueryRows[rowIndex]!,
              )
              const rowKey = keyOfPk(queryPrimaryKeys, record)
              const rowChanges = staged[rowKey]?.changes ?? {}
              const hasStaged = Object.prototype.hasOwnProperty.call(
                rowChanges,
                column.name,
              )
              const display = hasStaged
                ? rowChanges[column.name]
                : record[column.name]
              const isActive =
                activeCell?.rowKey === rowKey && activeCell.column === column.name
              if (isActive) {
                return (
                  <input
                    autoFocus
                    aria-label={`${column.name} row ${rowIndex + 1}`}
                    value={display ?? ''}
                    onChange={(event) =>
                      updateCell(record, column.name, event.target.value, queryPrimaryKeys)
                    }
                    onBlur={() => setActiveCell(null)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') setActiveCell(null)
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        revertCell(record, column.name, queryPrimaryKeys)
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
            renderActions={
              queryEditable
                ? (_row, rowIndex) => {
                    const record = recordFromColumns(
                      queryColumnsRaw,
                      visibleQueryRows[rowIndex]!,
                    )
                    const rowKey = keyOfPk(queryPrimaryKeys, record)
                    return pendingDelete === rowKey ? (
                      <>
                        <button
                          type="button"
                          onClick={() => void confirmDeleteQuery(record)}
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
                        disabled={saving}
                      >
                        <Icon name="trash" />
                        Delete
                      </button>
                    )
                  }
                : undefined
            }
          />
          <div ref={sentinelRef} className="infinite-sentinel" aria-hidden="true" />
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
            rowNumbers
            scrollRef={tableScrollRef}
            onScroll={handleTableScroll}
            columns={data.columns}
            rows={data.rows.map((row) =>
              data.columns.map((column) => row[column.name] ?? null),
            )}
            rowKey={(_row, rowIndex) => keyOfPk(data.primaryKeys, data.rows[rowIndex]!)}
            sort={sort}
            dir={dir}
            onSort={toggleSort}
            cellClassName={({ rowIndex, column }) => {
              const row = data.rows[rowIndex]!
              const rowKey = keyOfPk(data.primaryKeys, row)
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
              startCell(data.rows[rowIndex]!, column, data.primaryKeys)
            }
            renderCell={({ rowIndex, column }) => {
              const row = data.rows[rowIndex]!
              const rowKey = keyOfPk(data.primaryKeys, row)
              const rowNumber = rowIndex + 1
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
                    onChange={(event) =>
                      updateCell(row, column.name, event.target.value, data.primaryKeys)
                    }
                    onBlur={() => setActiveCell(null)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') setActiveCell(null)
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        revertCell(row, column.name, data.primaryKeys)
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
              const rowKey = keyOfPk(data.primaryKeys, row)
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

          <div ref={sentinelRef} className="infinite-sentinel" aria-hidden="true" />
        </>
      )}
    </section>

      {(queryMode || data !== null) && (
        <div className="data-footer" role="status">
          <div className="data-footer-top">
          <span className="data-footer-text">
            {queryMode
              ? `Query result${
                  queryTable !== null
                    ? ` · ${queryTable.entity} · table ${queryTable.table}`
                    : queryResult.entity !== undefined
                      ? ` · ${queryResult.entity}`
                      : ''
                } · Showing ${visibleQueryRows.length} of ${queryRowsLocal.length} rows${
                  visibleQueryRows.length < queryRowsLocal.length
                    ? ' — scroll to load more'
                    : ''
                }`
              : data !== null
                ? `${data.entity} · table ${data.table} · Showing ${data.rows.length} of ${data.total} rows${
                    data.rows.length < data.total ? ' — scroll to load more' : ''
                  }`
                : ''}
          </span>
          {loading && <span className="data-footer-loading">Loading…</span>}
          {stagedCount > 0 && (
            <span className="data-footer-pending">
              {stagedCount} unsaved {stagedCount === 1 ? 'change' : 'changes'}
            </span>
          )}
          </div>
          <div
            className="data-footer-hscroll"
            ref={footerScrollRef}
            onScroll={handleFooterScroll}
            title="Scroll the table horizontally"
          >
            <div
              className="data-footer-hscroll-spacer"
              style={{ width: tableScrollWidth > 0 ? `${tableScrollWidth}px` : undefined }}
            />
          </div>
        </div>
      )}
    </>
  )
}

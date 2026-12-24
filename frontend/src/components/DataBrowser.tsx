import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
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

const DEFAULT_PAGE_SIZE = 10
const MAX_PAGE_SIZE = 200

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

interface RowIdentity {
  /** Stable local identity for staging (PK values, or every column value). */
  rowKey: string
  /** Backend row key: PK values, or all column values for PK-less rows. */
  key: Record<string, string | null>
  /** True when the key is the primary key (PK cells themselves are not edited). */
  pkMode: boolean
}

/**
 * Identifies a row for editing/commit. With a primary key present in the
 * row, the key is the PK; otherwise the whole row (all given columns) is
 * the key, so tables without a PK — and query results without the PK
 * column — are editable too instead of read-only.
 */
function rowIdentityFor(args: {
  primaryKeys: readonly string[]
  resultColumns: readonly string[]
  keyColumns?: readonly string[]
  row: Record<string, string | null>
}): RowIdentity {
  const { primaryKeys, resultColumns, keyColumns, row } = args
  const hasPk =
    primaryKeys.length > 0 &&
    primaryKeys.every((pk) =>
      resultColumns.some((name) => name.toLowerCase() === pk.toLowerCase()),
    )
  if (hasPk) {
    return {
      rowKey: keyOfPk(primaryKeys, row),
      key: keyObjectPk(primaryKeys, row),
      pkMode: true,
    }
  }
  const columns = keyColumns ?? resultColumns
  return {
    rowKey: JSON.stringify(resultColumns.map((name) => rowValue(row, name))),
    key: Object.fromEntries(columns.map((name) => [name, rowValue(row, name)])),
    pkMode: false,
  }
}

/** Row identity against a known table: PK when present, else the result
 * columns that exist on that table (whole-row match for commit). */
function identityForTableRow(
  table: { primaryKeys: readonly string[]; columns: readonly { name: string }[] },
  resultColumns: readonly string[],
  row: Record<string, string | null>,
): RowIdentity {
  const metaNames = new Set(table.columns.map((column) => column.name.toLowerCase()))
  return rowIdentityFor({
    primaryKeys: table.primaryKeys,
    resultColumns,
    keyColumns: resultColumns.filter((name) => metaNames.has(name.toLowerCase())),
    row,
  })
}

/** Turns a query result row (array form) into a column-name record. */
function recordFromColumns(
  columns: readonly string[],
  row: readonly (string | null)[],
): Record<string, string | null> {
  return Object.fromEntries(columns.map((name, index) => [name, row[index] ?? null]))
}

interface StagedRow {
  key: Record<string, string | null>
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
  const pageSizeId = useId()

  const [data, setData] = useState<ConsoleRowsPage | null>(null)
  const [page, setPage] = useState(1)
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const tableScrollRef = useRef<HTMLDivElement | null>(null)

  // A SELECT result from the console replaces the browse grid; its rows are
  // kept locally so committed cell edits can be applied in place.
  const queryMode = queryResult?.kind === 'select'
  const queryEntity = queryMode ? queryResult.entity : undefined
  const [queryRowsLocal, setQueryRowsLocal] = useState<(string | null)[][]>([])
  const [queryVisibleCount, setQueryVisibleCount] = useState(DEFAULT_PAGE_SIZE)
  // Rows loaded per batch (browse page / query slice); user-settable, default 10.
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE)
  const [pageSizeInput, setPageSizeInput] = useState(String(DEFAULT_PAGE_SIZE))
  const pageSizeRef = useRef(DEFAULT_PAGE_SIZE)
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
  const [selectedRowKey, setSelectedRowKey] = useState<string | null>(null)

  // A new console result starts from its first rows with no staged edits.
  useEffect(() => {
    setQueryVisibleCount(pageSizeRef.current)
    setQueryRowsLocal(
      queryResult?.kind === 'select' ? (queryResult.rows ?? []).map((row) => [...row]) : [],
    )
    setQueryTable(null)
    setStaged({})
    setActiveCell(null)
    setPendingDelete(null)
    setSelectedRowKey(null)
  }, [queryResult])

  // The queried table's metadata (primary key, types) makes its result rows
  // editable exactly like browsed rows when the PK column is in the result.
  useEffect(() => {
    if (!queryMode || queryEntity === undefined || databaseName === '') return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    // A failed metadata load (e.g. session reconnecting) must not leave the
    // result permanently read-only: fall back to the rows endpoint (it
    // returns the same metadata) and retry a few times before giving up.
    async function loadMetadata() {
      attempts += 1
      try {
        const table = await getConsoleTable(queryEntity!)
        if (!cancelled) setQueryTable(table)
        return
      } catch {
        // fall through to the rows endpoint / retry below
      }
      try {
        const page = await getConsoleRows(queryEntity!, { page: 1, pageSize: 1 })
        if (!cancelled) setQueryTable(page)
        return
      } catch {
        // fall through to retry
      }
      if (!cancelled && attempts < 4) {
        timer = setTimeout(loadMetadata, 600 * attempts)
      }
    }
    void loadMetadata()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [queryMode, queryEntity, databaseName])

  useEffect(() => {
    if (entity === '' || databaseName === '') return
    let cancelled = false
    getConsoleRows(entity, {
      page,
      pageSize,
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
          const idOf = (row: Record<string, string | null>) =>
            rowIdentityFor({
              primaryKeys: next.primaryKeys,
              resultColumns: next.columns.map((column) => column.name),
              row,
            }).rowKey
          const seen = new Set(previous.rows.map(idOf))
          const appended = next.rows.filter((row) => !seen.has(idOf(row)))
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
  }, [entity, databaseName, page, pageSize, sort, dir, search, reloadKey])

  const busy =
    loading || (data === null && entity !== '' && databaseName !== '' && error === '')

  function beginChange() {
    setLoading(true)
    setError('')
    setCommitNotice('')
    setSelectedRowKey(null)
    setPendingDelete(null)
  }

  function handlePageSizeChange(value: string) {
    setPageSizeInput(value)
    const next = Number.parseInt(value, 10)
    if (!Number.isInteger(next) || next < 1 || next > MAX_PAGE_SIZE) return
    pageSizeRef.current = next
    setPageSize(next)
    setPage(1)
    setQueryVisibleCount(next)
    beginChange()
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

  function startCell(
    column: { name: string; primaryKey?: boolean },
    identity: RowIdentity,
  ) {
    if ((identity.pkMode && column.primaryKey) || adding || saving) return
    setActiveCell({ rowKey: identity.rowKey, column: column.name })
    setPendingDelete(null)
    setError('')
    setCommitNotice('')
  }

  function updateCell(
    row: Record<string, string | null>,
    columnName: string,
    value: string,
    identity: RowIdentity,
  ) {
    const rowKey = identity.rowKey
    setStaged((current) => {
      const existing = current[rowKey] ?? { key: identity.key, changes: {} }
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

  function revertCell(columnName: string, identity: RowIdentity) {
    const rowKey = identity.rowKey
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
        const canonicalKey = (key: Record<string, string | null>) =>
          JSON.stringify(
            Object.keys(key)
              .sort()
              .map((name) => [name.toLowerCase(), key[name] ?? null]),
          )
        const pendingByKey = new Map(
          pending.map((entry) => [canonicalKey(entry.key), entry.changes]),
        )
        setQueryRowsLocal((rows) =>
          rows.map((row) => {
            const record = recordFromColumns(queryColumns, row)
            const identity = identityForTableRow(queryTable, queryColumns, record)
            const changes = pendingByKey.get(canonicalKey(identity.key))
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
    const identity = identityForTableRow(queryTable, queryResult?.columns ?? [], row)
    const rowKey = identity.rowKey
    setSaving(true)
    setError('')
    try {
      await deleteConsoleRow(queryTable.entity, identity.key)
      setPendingDelete(null)
      setSelectedRowKey(null)
      setActiveCell(null)
      setQueryRowsLocal((rows) =>
        rows.filter(
          (entry) =>
            identityForTableRow(
              queryTable,
              queryResult?.columns ?? [],
              recordFromColumns(queryResult?.columns ?? [], entry),
            ).rowKey !== rowKey,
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
      const identity = rowIdentityFor({
        primaryKeys: data.primaryKeys,
        resultColumns: data.columns.map((column) => column.name),
        row,
      })
      await deleteConsoleRow(entity, identity.key)
      setPendingDelete(null)
      setSelectedRowKey(null)
      setActiveCell(null)
      const rowKey = identity.rowKey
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
              Math.min(count + pageSize, queryRowsLocal.length),
            )
          }
        } else if (data !== null && !loading && data.rows.length < data.total) {
          setLoading(true)
          setPage((current) => current + 1)
        }
      },
      { root: tableScrollRef.current ?? undefined, rootMargin: '200px' },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [queryMode, queryVisibleCount, queryRowsLocal.length, data, loading, pageSize])

  if (databaseName === '') {
    return (
      <section className="panel data-browser">
        <h2>Data Browser</h2>
        <p className="insert-hint">Connect to a database first.</p>
      </section>
    )
  }

  const editable = data !== null
  const browseIdentityFor = (row: Record<string, string | null>) =>
    rowIdentityFor({
      primaryKeys: data?.primaryKeys ?? [],
      resultColumns: data?.columns.map((column) => column.name) ?? [],
      row,
    })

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
  // Editable whenever the queried table is known and at least one result
  // column belongs to it (PK key when the PK is in the result, otherwise a
  // whole-row match) — no read-only mode for single-table results.
  const queryEditable =
    queryMode &&
    queryTable !== null &&
    queryGridColumns.some((column) => queryMetaByName.has(column.name.toLowerCase()))
  const queryIdentityFor = (record: Record<string, string | null>) =>
    identityForTableRow(
      { primaryKeys: queryPrimaryKeys, columns: queryTable?.columns ?? [] },
      queryColumnsRaw,
      record,
    )
  const visibleQueryRows = queryRowsLocal.slice(0, queryVisibleCount)
  const selectedBrowseRow =
    selectedRowKey === null || data === null
      ? undefined
      : data.rows.find((row) => browseIdentityFor(row).rowKey === selectedRowKey)
  const selectedQueryRecord =
    selectedRowKey === null
      ? undefined
      : queryRowsLocal
          .map((row) => recordFromColumns(queryColumnsRaw, row))
          .find((record) => queryIdentityFor(record).rowKey === selectedRowKey)

  async function handleConfirmDeleteSelected() {
    if (queryMode) {
      if (selectedQueryRecord !== undefined) await confirmDeleteQuery(selectedQueryRecord)
    } else if (selectedBrowseRow !== undefined) {
      await confirmDelete(selectedBrowseRow)
    }
  }
  const queryCsvHref =
    queryMode && queryResult.columns !== undefined
      ? `data:text/csv;charset=utf-8,${encodeURIComponent(
          `\uFEFF${[
            queryResult.columns.map(csvCell).join(','),
            ...queryRowsLocal.map((row) => row.map(csvCell).join(',')),
          ].join('\r\n')}`,
        )}`
      : ''

  return (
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
              SQL query result below. Press{' '}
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
          <button type="submit" className="btn-ghost" disabled={busy || queryMode}>
            <Icon name="search" />
            Search
          </button>
          <button
            type="button"
            className="btn-ghost"
            onClick={clearSearch}
            disabled={busy || queryMode || (search === '' && searchInput === '')}
          >
            <Icon name="x" />
            Clear
          </button>
        </form>

        <div className="data-actions">
          <div className="form-field data-page-size">
            <label htmlFor={pageSizeId}>Rows per page</label>
            <input
              id={pageSizeId}
              type="number"
              min={1}
              max={MAX_PAGE_SIZE}
              value={pageSizeInput}
              onChange={(event) => handlePageSizeChange(event.target.value)}
              onBlur={() => setPageSizeInput(String(pageSize))}
            />
          </div>
          {pendingDelete !== null && pendingDelete === selectedRowKey ? (
            <>
              <button
                type="button"
                className="btn-danger"
                onClick={() => void handleConfirmDeleteSelected()}
                disabled={saving}
              >
                <Icon name="trash" />
                Confirm delete
              </button>
              <button
                type="button"
                className="btn-ghost"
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
              className="btn-danger"
              onClick={() => {
                if (selectedRowKey !== null) setPendingDelete(selectedRowKey)
              }}
              disabled={
                selectedRowKey === null ||
                saving ||
                adding ||
                (queryMode ? !queryEditable : !editable)
              }
            >
              <Icon name="trash" />
              Delete
            </button>
          )}
          <button
            type="button"
            className="btn-ghost"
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
            className="btn-primary"
            onClick={() => void commitChanges()}
            disabled={stagedCount === 0 || saving || busy}
          >
            <Icon name="check" />
            Commit changes
          </button>
          <button
            type="button"
            className="btn-ghost"
            onClick={discardChanges}
            disabled={stagedCount === 0 || saving || busy}
          >
            <Icon name="undo" />
            Discard changes
          </button>
          <button type="button" className="btn-ghost" onClick={reload} disabled={busy || queryMode}>
            <Icon name="refresh" />
            Refresh
          </button>
          <BusyButton
            type="button"
            className="btn-ghost"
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
            className="btn-ghost"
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
            framed
            scrollRef={tableScrollRef}
            afterTable={<div ref={sentinelRef} className="infinite-sentinel" aria-hidden="true" />}
            className="console-result"
            columns={queryGridColumns}
            rows={visibleQueryRows}
            rowKey={(_row, rowIndex) =>
              queryIdentityFor(recordFromColumns(queryColumnsRaw, visibleQueryRows[rowIndex]!))
                .rowKey
            }
            cellClassName={({ rowIndex, column }) => {
              const record = recordFromColumns(
                queryColumnsRaw,
                visibleQueryRows[rowIndex]!,
              )
              const identity = queryIdentityFor(record)
              const rowKey = identity.rowKey
              const hasStaged = Object.prototype.hasOwnProperty.call(
                staged[rowKey]?.changes ?? {},
                column.name,
              )
              return [
                'data-cell',
                (identity.pkMode && column.primaryKey) || !queryEditable
                  ? 'is-readonly'
                  : 'is-editable',
                hasStaged ? 'is-dirty' : '',
              ]
                .filter(Boolean)
                .join(' ')
            }}
            onCellClick={
              queryEditable
                ? ({ rowIndex, column }) =>
                    startCell(
                      column,
                      queryIdentityFor(
                        recordFromColumns(queryColumnsRaw, visibleQueryRows[rowIndex]!),
                      ),
                    )
                : undefined
            }
            renderCell={({ rowIndex, column }) => {
              const record = recordFromColumns(
                queryColumnsRaw,
                visibleQueryRows[rowIndex]!,
              )
              const identity = queryIdentityFor(record)
              const rowKey = identity.rowKey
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
                      updateCell(record, column.name, event.target.value, identity)
                    }
                    onBlur={() => setActiveCell(null)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') setActiveCell(null)
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        revertCell(column.name, identity)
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
            selectedRowKey={selectedRowKey}
            onRowClick={({ rowIndex }) => {
              const identity = queryIdentityFor(
                recordFromColumns(queryColumnsRaw, visibleQueryRows[rowIndex]!),
              )
              setSelectedRowKey(identity.rowKey)
              setPendingDelete(null)
            }}
          />
        </>
      ) : entity === '' ? (
        <p className="insert-hint">Select a table to browse its data.</p>
      ) : data === null ? null : (
        <>
          <p className="insert-hint">
            {data.entity} · table {data.table} · {data.total}{' '}
            {data.total === 1 ? 'row' : 'rows'}
          </p>

          <ResultGrid
            rowNumbers
            framed
            scrollRef={tableScrollRef}
            afterTable={<div ref={sentinelRef} className="infinite-sentinel" aria-hidden="true" />}
            columns={data.columns}
            rows={data.rows.map((row) =>
              data.columns.map((column) => row[column.name] ?? null),
            )}
            rowKey={(_row, rowIndex) => browseIdentityFor(data.rows[rowIndex]!).rowKey}
            sort={sort}
            dir={dir}
            onSort={toggleSort}
            cellClassName={({ rowIndex, column }) => {
              const row = data.rows[rowIndex]!
              const identity = browseIdentityFor(row)
              const rowKey = identity.rowKey
              const hasStaged = Object.prototype.hasOwnProperty.call(
                staged[rowKey]?.changes ?? {},
                column.name,
              )
              return [
                'data-cell',
                (identity.pkMode && column.primaryKey) || !editable
                  ? 'is-readonly'
                  : 'is-editable',
                hasStaged ? 'is-dirty' : '',
              ]
                .filter(Boolean)
                .join(' ')
            }}
            onCellClick={({ rowIndex, column }) =>
              startCell(column, browseIdentityFor(data.rows[rowIndex]!))
            }
            renderCell={({ rowIndex, column }) => {
              const row = data.rows[rowIndex]!
              const identity = browseIdentityFor(row)
              const rowKey = identity.rowKey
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
                      updateCell(row, column.name, event.target.value, identity)
                    }
                    onBlur={() => setActiveCell(null)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') setActiveCell(null)
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        revertCell(column.name, identity)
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
            selectedRowKey={selectedRowKey}
            onRowClick={({ rowIndex }) => {
              const identity = browseIdentityFor(data.rows[rowIndex]!)
              setSelectedRowKey(identity.rowKey)
              setPendingDelete(null)
            }}
          />

          {data.rows.length === 0 && !adding && <p className="insert-hint">No rows found.</p>}
        </>
      )}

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
        </div>
      )}
    </section>
  )
}

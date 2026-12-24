import { useEffect, useId, useRef, useState } from 'react'
import {
  commitConsoleChanges,
  deleteConsoleRow,
  getConsoleRows,
  getConsoleTable,
  insertConsoleRow,
  runConsoleQuery,
  type ConsoleQueryResult,
  type ConsoleTable,
} from '../api/client'
import { Icon } from './Icon'
import { ResultGrid } from './ResultGrid'

export interface DataBrowserProps {
  /** The connected database's name; empty until connected. */
  databaseName: string
  /**
   * The SELECT result from the SQL Console above. This grid has exactly one
   * mode: it shows that result (against the queried table) and nothing else.
   */
  queryResult?: ConsoleQueryResult | null
  /** Receives a refreshed result after Add row re-runs the SQL Console query. */
  onResult?: (result: ConsoleQueryResult) => void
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
 * The Data Browser: a single mode only. It displays the SELECT result coming
 * from the SQL Console above, against the queried table — click a cell to
 * stage edits (or click a row to select it), then **Commit changes** applies
 * every staged edit to the queried table in one transaction, or **Delete**
 * (top toolbar) removes the selected row.
 */
export function DataBrowser({ databaseName, queryResult = null, onResult }: DataBrowserProps) {
  const pageSizeId = useId()

  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const tableScrollRef = useRef<HTMLDivElement | null>(null)

  const queryMode = queryResult?.kind === 'select'
  const queryEntity = queryMode ? queryResult.entity : undefined
  const [queryRowsLocal, setQueryRowsLocal] = useState<(string | null)[][]>([])
  const [queryVisibleCount, setQueryVisibleCount] = useState(DEFAULT_PAGE_SIZE)
  // Rows revealed per batch; user-settable, default 10.
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE)
  const [pageSizeInput, setPageSizeInput] = useState(String(DEFAULT_PAGE_SIZE))
  const pageSizeRef = useRef(DEFAULT_PAGE_SIZE)
  const [queryTable, setQueryTable] = useState<ConsoleTable | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [commitNotice, setCommitNotice] = useState('')

  // Cell edits accumulate until Commit changes is pressed.
  const [staged, setStaged] = useState<Record<string, StagedRow>>({})
  const [activeCell, setActiveCell] = useState<{ rowKey: string; column: string } | null>(null)
  const [pendingDelete, setPendingDelete] = useState<string | null>(null)
  const [selectedRowKey, setSelectedRowKey] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [newRow, setNewRow] = useState<Record<string, string>>({})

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
    setAdding(false)
    setNewRow({})
  }, [queryResult])

  // The queried table's metadata (primary key, types) makes its result rows
  // editable exactly like browsed rows when the PK column is in the result.
  useEffect(() => {
    if (!queryMode || queryEntity === undefined || databaseName === '') return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    // A failed metadata load (e.g. session reconnecting) must not leave the
    // result permanently uneditable: fall back to the rows endpoint (it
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

  function handlePageSizeChange(value: string) {
    setPageSizeInput(value)
    const next = Number.parseInt(value, 10)
    if (!Number.isInteger(next) || next < 1 || next > MAX_PAGE_SIZE) return
    pageSizeRef.current = next
    setPageSize(next)
    setQueryVisibleCount(next)
    setSelectedRowKey(null)
    setPendingDelete(null)
    setError('')
    setCommitNotice('')
  }

  function startCell(column: { name: string; primaryKey?: boolean }, identity: RowIdentity) {
    if ((identity.pkMode && column.primaryKey) || saving) return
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
  const stagedCount = stagedRows.reduce(
    (total, entry) => total + Object.keys(entry.changes).length,
    0,
  )

  async function commitChanges() {
    if (stagedRows.length === 0 || queryTable === null) return
    const pending = stagedRows
    setSaving(true)
    setError('')
    setCommitNotice('')
    try {
      const result = await commitConsoleChanges(
        queryTable.entity,
        pending.map((entry) => ({ key: entry.key, changes: entry.changes })),
      )
      setStaged({})
      setActiveCell(null)
      // Apply the committed values to the local query rows in place.
      const queryColumns = queryResult?.columns ?? []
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

  /** Inserts the new-row form into the queried table, then re-runs the query. */
  async function insertRow() {
    if (queryTable === null) return
    setSaving(true)
    setError('')
    try {
      await insertConsoleRow(queryTable.entity, newRow)
      setAdding(false)
      setNewRow({})
      const sqlText = queryResult?.sql
      if (sqlText !== undefined) {
        const refreshed = await runConsoleQuery(sqlText)
        onResult?.({
          ...refreshed,
          sql: sqlText,
          entity: queryTable.entity,
          table: queryTable.table,
        })
      } else {
        // No stored SQL to re-run: show the inserted row from the form values.
        const appended = (queryResult?.columns ?? []).map(
          (name) => newRow[name] ?? null,
        ) as (string | null)[]
        setQueryRowsLocal((rows) => [...rows, appended])
      }
      setCommitNotice('Row added to the queried table.')
    } catch (insertError) {
      setError(errorMessage(insertError))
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

  // Reveal the next batch of query rows when the sentinel inside the framed
  // grid scrolls into view (auto lazy load, rows-per-page at a time).
  useEffect(() => {
    const sentinel = sentinelRef.current
    if (sentinel === null || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        if (queryMode && queryVisibleCount < queryRowsLocal.length) {
          setQueryVisibleCount((count) =>
            Math.min(count + pageSize, queryRowsLocal.length),
          )
        }
      },
      { root: tableScrollRef.current ?? undefined, rootMargin: '200px' },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [queryMode, queryVisibleCount, queryRowsLocal.length, pageSize])

  if (databaseName === '') {
    return (
      <section className="panel data-browser">
        <h2>Data Browser</h2>
        <p className="insert-hint">Connect to a database first.</p>
      </section>
    )
  }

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
  const selectedQueryRecord =
    selectedRowKey === null
      ? undefined
      : queryRowsLocal
          .map((row) => recordFromColumns(queryColumnsRaw, row))
          .find((record) => queryIdentityFor(record).rowKey === selectedRowKey)

  async function handleConfirmDeleteSelected() {
    if (selectedQueryRecord !== undefined) await confirmDeleteQuery(selectedQueryRecord)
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
              <strong>Commit changes</strong>; click a row to select it for <strong>Delete</strong>.
            </>
          ) : (
            <>SQL query result below.</>
          )
        ) : (
          <>Run a query in the SQL Console above — its result appears here and can be edited.</>
        )}
      </p>

      <div className="data-toolbar">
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
              disabled={selectedRowKey === null || saving || !queryEditable}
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
              setSelectedRowKey(null)
              setNewRow({})
            }}
            disabled={!queryEditable || saving || adding}
          >
            <Icon name="plus" />
            Add row
          </button>
          {adding && (
            <>
              <button
                type="button"
                className="btn-primary"
                onClick={() => void insertRow()}
                disabled={saving}
              >
                <Icon name="save" />
                Save
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  setAdding(false)
                  setNewRow({})
                }}
                disabled={saving}
              >
                <Icon name="x" />
                Cancel
              </button>
            </>
          )}
          <button
            type="button"
            className="btn-primary"
            onClick={() => void commitChanges()}
            disabled={stagedCount === 0 || saving}
          >
            <Icon name="check" />
            Commit changes
          </button>
          <button
            type="button"
            className="btn-ghost"
            onClick={discardChanges}
            disabled={stagedCount === 0 || saving}
          >
            <Icon name="undo" />
            Discard changes
          </button>
        </div>
      </div>

      {stagedCount > 0 && (
        <p className="insert-hint">
          {stagedCount} unsaved cell {stagedCount === 1 ? 'change' : 'changes'} pending.
        </p>
      )}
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
            onCellClick={({ rowIndex, column }) =>
              startCell(column, queryIdentityFor(recordFromColumns(queryColumnsRaw, visibleQueryRows[rowIndex]!)))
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
            extraRow={
              adding && queryTable !== null ? (
                <tr className="data-new-row">
                  <td className="row-number" />
                  {queryGridColumns.map((column) => (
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
                </tr>
              ) : undefined
            }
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
      ) : (
        <p className="insert-hint">No result yet — run a query above.</p>
      )}

      {queryMode && (
        <div className="data-footer" role="status">
          <div className="data-footer-top">
            <span className="data-footer-text">
              Query result
              {queryTable !== null &&
                ` · ${queryTable.entity} · table ${queryTable.table}`}
              {queryTable === null &&
                queryResult.entity !== undefined &&
                ` · ${queryResult.entity}`}
              {` · Showing ${visibleQueryRows.length} of ${queryRowsLocal.length} rows${
                visibleQueryRows.length < queryRowsLocal.length
                  ? ' — scroll to load more'
                  : ''
              }`}
            </span>
            {saving && <span className="data-footer-loading">Saving…</span>}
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

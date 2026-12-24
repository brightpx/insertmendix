import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { createPortal } from 'react-dom'
import {
  commitConsoleChanges,
  deleteConsoleRow,
  getConsoleRows,
  getConsoleTable,
  getEntity,
  insertConsoleRow,
  runConsoleQuery,
  type AssociationMeta,
  type ConsoleQueryResult,
  type ConsoleTable,
  type Dialect,
  type EntitySummary,
} from '../api/client'
import { BusyButton } from './BusyButton'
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
  /**
   * Receives a new result: 'replace' for Add-row refreshes, 'push' (default)
   * when navigating via the References popup's Open button.
   */
  onResult?: (result: ConsoleQueryResult, nav?: 'push' | 'replace') => void
  /** Whether a previous query result is available to go back to. */
  canGoBack?: boolean
  onBack?: () => void
  /** Puts a generated query (References ▸ Open) into the SQL Console box. */
  onOpenQuery?: (sql: string) => void
  /** Associations of the queried entity; FK columns open a References popup on click. */
  associations?: AssociationMeta[]
  /** Catalog entities, used to resolve an association's referenced table. */
  entities?: EntitySummary[]
  dialect?: Dialect
}

interface RefPopupState {
  columnName: string
  value: string | null
  association: AssociationMeta | null
  targetEntity: EntitySummary | null
}

/** Finds the outgoing association stored in the given grid column, if any. */
function associationForColumn(
  associations: readonly AssociationMeta[],
  table: ConsoleTable | null,
  columnName: string,
): AssociationMeta | null {
  const onColumn = (entry: AssociationMeta) =>
    entry.column !== '' && entry.column.toLowerCase() === columnName.toLowerCase()
  return (
    associations.find(
      (entry) =>
        onColumn(entry) &&
        entry.storage === 1 &&
        (table === null || entry.table.toLowerCase() === table.table.toLowerCase()),
    ) ??
    (table === null ? associations.find(onColumn) ?? null : null)
  )
}

/**
 * Resolves an association to its referenced catalog entity. Mendix names
 * associations `<SourceEntity>_<Association>`, and the target entity is
 * usually `<Module>.<Association>` in some module (`CC.Customer_IDType` ->
 * `ParCC.IDType`); System.owner/changedBy point at System.User.
 */
function resolveReferenceTarget(
  association: AssociationMeta,
  entities: readonly EntitySummary[],
  sourceEntityName: string,
): EntitySummary | null {
  const short = association.name.includes('_')
    ? association.name.slice(association.name.lastIndexOf('_') + 1)
    : (association.name.split('.').pop() ?? association.name)
  if (
    association.name.toLowerCase().startsWith('system.') &&
    (short.toLowerCase() === 'owner' || short.toLowerCase() === 'changedby')
  ) {
    return entities.find((entity) => entity.entityName === 'System.User') ?? null
  }
  const candidates = entities.filter(
    (entity) =>
      (entity.entityName.split('.').pop() ?? '').toLowerCase() === short.toLowerCase(),
  )
  if (candidates.length === 0) return null
  if (candidates.length === 1) return candidates[0]!
  const sourceModule = sourceEntityName.split('.')[0]?.toLowerCase()
  return (
    candidates.find(
      (entity) => entity.entityName.split('.')[0]?.toLowerCase() === sourceModule,
    ) ?? candidates[0]!
  )
}

function quoteIdentForDialect(dialect: Dialect | undefined, ident: string): string {
  return dialect === 'sqlserver'
    ? `[${ident.replace(/\]/g, '')}]`
    : `"${ident.replace(/"/g, '""')}"`
}

function sqlLiteralForValue(value: string): string {
  const trimmed = value.trim()
  if (/^-?\d+$/.test(trimmed)) return trimmed
  return `'${value.replace(/'/g, "''")}'`
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const DEFAULT_PAGE_SIZE = 10
const MAX_PAGE_SIZE = 200

// Framed-grid windowing: only the rows near the viewport are mounted (the
// rest is spacer height), so a 16k-row result stays at a few hundred DOM
// rows instead of hundreds of thousands. Row height is measured from the
// rendered rows and refined as the user scrolls.
const GRID_WINDOW_BUFFER = 6
const DEFAULT_ROW_HEIGHT = 26
const NO_COLUMNS: { name: string }[] = []
const NO_KEYS: string[] = []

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
export function DataBrowser({
  databaseName,
  queryResult = null,
  onResult,
  canGoBack = false,
  onBack,
  onOpenQuery,
  associations = [],
  entities = [],
  dialect,
}: DataBrowserProps) {
  const pageSizeId = useId()

  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const tableScrollRef = useRef<HTMLDivElement | null>(null)

  const queryMode = queryResult?.kind === 'select'
  const queryEntity = queryMode ? queryResult.entity : undefined
  // Local rows copied for edits/commits, tagged with the result they belong to.
  // Until the reset effect copies a new result in, read that result's own rows
  // (and tag every update with its result): otherwise the page-loading effect
  // runs in the same commit with the previous result's row count, fetches an
  // overlapping offset and appends a duplicate row when a query is re-run.
  const [queryRowsState, setQueryRowsState] = useState<{
    result: ConsoleQueryResult | null
    rows: (string | null)[][]
  }>({ result: null, rows: [] })
  const queryRowsLocal =
    queryRowsState.result === queryResult
      ? queryRowsState.rows
      : queryResult?.kind === 'select'
        ? (queryResult.rows ?? [])
        : []
  function updateQueryRows(
    result: ConsoleQueryResult | null,
    update: (rows: (string | null)[][]) => (string | null)[][],
  ): void {
    setQueryRowsState((current) => {
      const base =
        current.result === result
          ? current.rows
          : result?.kind === 'select'
            ? (result.rows ?? [])
            : []
      return { result, rows: update(base) }
    })
  }
  const [queryVisibleCount, setQueryVisibleCount] = useState(DEFAULT_PAGE_SIZE)
  // Rows revealed per batch; user-settable, default 10.
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE)
  const [pageSizeInput, setPageSizeInput] = useState(String(DEFAULT_PAGE_SIZE))
  const pageSizeRef = useRef(DEFAULT_PAGE_SIZE)
  const [queryTable, setQueryTable] = useState<ConsoleTable | null>(null)
  const [saving, setSaving] = useState(false)
  const [exporting, setExporting] = useState<'csv' | 'xlsx' | ''>('')
  const [exportNotice, setExportNotice] = useState('')
  const [exportProgress, setExportProgress] = useState({ value: 0, max: 1 })
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreExhausted, setMoreExhausted] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [error, setError] = useState('')
  const [commitNotice, setCommitNotice] = useState('')

  // Cell edits accumulate until Commit changes is pressed.
  const [staged, setStaged] = useState<Record<string, StagedRow>>({})
  const [activeCell, setActiveCell] = useState<{ rowKey: string; column: string } | null>(null)
  const [pendingDelete, setPendingDelete] = useState<string | null>(null)
  const [selectedRowKey, setSelectedRowKey] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [newRow, setNewRow] = useState<Record<string, string>>({})
  const [fetchedAssociations, setFetchedAssociations] = useState<AssociationMeta[]>([])
  const fetchedForEntityRef = useRef<string | null>(null)
  const [refPopup, setRefPopup] = useState<RefPopupState | null>(null)
  const [refRows, setRefRows] = useState<ConsoleQueryResult | null>(null)
  const [refLoading, setRefLoading] = useState(false)
  const [refError, setRefError] = useState('')
  const refRequestRef = useRef(0)
  const popupRef = useRef<HTMLDivElement | null>(null)
  const loadingMoreRef = useRef(false)
  const activeResultRef = useRef<ConsoleQueryResult | null>(null)
  const [popupPos, setPopupPos] = useState<{ x: number; y: number } | null>(null)
  const [popupSize, setPopupSize] = useState<{ w: number; h: number } | null>(null)
  const [gridScroll, setGridScroll] = useState({ top: 0, height: 0 })
  const [gridRowHeight, setGridRowHeight] = useState(DEFAULT_ROW_HEIGHT)
  const gridScrollRafRef = useRef(0)
  const rowHeightsRef = useRef(new Map<number, number>())

  // A new console result starts from its first rows with no staged edits.
  useEffect(() => {
    setQueryVisibleCount(pageSizeRef.current)
    setQueryRowsState({
      result: queryResult ?? null,
      rows:
        queryResult?.kind === 'select'
          ? (queryResult.rows ?? []).map((row) => [...row])
          : [],
    })
    // Same table re-queried: its metadata is still valid. Another table (or a
    // non-table result): clear it so the metadata effect loads the new one.
    setQueryTable((current) =>
      current !== null && current.entity === queryResult?.entity ? current : null,
    )
    setStaged({})
    setActiveCell(null)
    setPendingDelete(null)
    setSelectedRowKey(null)
    setAdding(false)
    setNewRow({})
    setRefPopup(null)
    setRefRows(null)
    setRefError('')
    setExporting('')
    setExportNotice('')
    setExportProgress({ value: 0, max: 1 })
    setLoadingMore(false)
    setMoreExhausted(false)
    loadingMoreRef.current = false
    activeResultRef.current = queryResult ?? null
    setGridScroll({ top: 0, height: 0 })
    rowHeightsRef.current.clear()
    const scrollFrame = tableScrollRef.current
    if (scrollFrame !== null) {
      if (typeof scrollFrame.scrollTo === 'function') {
        scrollFrame.scrollTo({ top: 0 })
      } else {
        scrollFrame.scrollTop = 0
      }
    }
  }, [queryResult])

  // Escape closes the References popup.
  useEffect(() => {
    if (refPopup === null) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setRefPopup(null)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [refPopup])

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
    // queryResult: retry metadata on a re-run of the same query after a failure.
  }, [queryMode, queryEntity, databaseName, queryResult])

  // Preload the queried entity's associations so reference cells are known
  // by click time (the HomePage detail load can lag behind a fresh query).
  useEffect(() => {
    if (!queryMode || queryEntity === undefined) return
    if (fetchedForEntityRef.current === queryEntity) return
    let cancelled = false
    getEntity(queryEntity)
      .then((detail) => {
        if (cancelled) return
        fetchedForEntityRef.current = queryEntity
        setFetchedAssociations(detail.associations)
      })
      .catch(() => {
        // The click handler loads on demand as a fallback.
      })
    return () => {
      cancelled = true
    }
  }, [queryMode, queryEntity])

  const effectiveAssociations =
    fetchedAssociations.length > 0 ? fetchedAssociations : associations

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
      updateQueryRows(queryResult ?? null, (rows) =>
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
      updateQueryRows(queryResult ?? null, (rows) =>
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
        onResult?.(
          {
            ...refreshed,
            sql: sqlText,
            entity: queryTable.entity,
            table: queryTable.table,
          },
          'replace',
        )
      } else {
        // No stored SQL to re-run: show the inserted row from the form values.
        const appended = (queryResult?.columns ?? []).map(
          (name) => newRow[name] ?? null,
        ) as (string | null)[]
        updateQueryRows(queryResult ?? null, (rows) => [...rows, appended])
      }
      setCommitNotice('Row added to the queried table.')
    } catch (insertError) {
      setError(errorMessage(insertError))
    } finally {
      setSaving(false)
    }
  }

  /** Opens the References popup for a reference cell and queries its row. */
  async function openReferences(
    record: Record<string, string | null>,
    columnName: string,
    associationOverride?: AssociationMeta | null,
  ) {
    const association =
      associationOverride ??
      associationForColumn(effectiveAssociations, queryTable, columnName)
    const targetEntity =
      association === null
        ? null
        : resolveReferenceTarget(association, entities, queryTable?.entity ?? '')
    const value = rowValue(record, columnName)
    const requestId = refRequestRef.current + 1
    refRequestRef.current = requestId
    setRefPopup({ columnName, value, association, targetEntity })
    setPopupPos(null)
    setPopupSize(null)
    setRefRows(null)
    setRefError('')
    if (association === null || targetEntity === null || value === null || value === '') {
      setRefLoading(false)
      return
    }
    setRefLoading(true)
    const pkColumn = association.parentColumn === '' ? 'id' : association.parentColumn
    const sql = `SELECT * FROM ${quoteIdentForDialect(dialect, targetEntity.tableName)} WHERE ${quoteIdentForDialect(dialect, pkColumn)} = ${sqlLiteralForValue(value)}`
    try {
      const result = await runConsoleQuery(sql)
      if (refRequestRef.current !== requestId) return
      if (result.kind === 'select') setRefRows(result)
      else setRefError('The reference query returned no rows.')
    } catch (loadError) {
      if (refRequestRef.current === requestId) setRefError(errorMessage(loadError))
    } finally {
      if (refRequestRef.current === requestId) setRefLoading(false)
    }
  }

  /** Drags the References popup by its header (double-click resets it). */
  function startPopupDrag(event: ReactMouseEvent<HTMLDivElement>) {
    if ((event.target as HTMLElement).closest('button') !== null) return
    const rect = popupRef.current?.getBoundingClientRect()
    if (rect === undefined) return
    const offsetX = event.clientX - rect.left
    const offsetY = event.clientY - rect.top
    setPopupPos({ x: rect.left, y: rect.top })
    const onMove = (moveEvent: MouseEvent) => {
      setPopupPos({
        x: Math.min(Math.max(8, moveEvent.clientX - offsetX), window.innerWidth - 80),
        y: Math.min(Math.max(8, moveEvent.clientY - offsetY), window.innerHeight - 48),
      })
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  /** Resizes the References popup from its bottom-right grip. */
  function startPopupResize(event: ReactMouseEvent<HTMLDivElement>) {
    event.preventDefault()
    event.stopPropagation()
    const rect = popupRef.current?.getBoundingClientRect()
    if (rect === undefined) return
    const startX = event.clientX
    const startY = event.clientY
    const startW = rect.width
    const startH = rect.height
    setPopupPos({ x: rect.left, y: rect.top })
    setPopupSize({ w: startW, h: startH })
    const onMove = (moveEvent: MouseEvent) => {
      setPopupSize({
        w: Math.min(
          Math.max(320, startW + moveEvent.clientX - startX),
          Math.max(360, window.innerWidth - 16),
        ),
        h: Math.min(
          Math.max(220, startH + moveEvent.clientY - startY),
          Math.max(260, window.innerHeight - 16),
        ),
      })
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  /** Opens the referenced table as a fresh SQL Console result. */
  async function openReferencedTable() {
    if (refPopup?.targetEntity == null) return
    const target = refPopup.targetEntity
    const sql = `SELECT * FROM ${quoteIdentForDialect(dialect, target.tableName)}`
    setRefPopup(null)
    onOpenQuery?.(sql)
    try {
      const result = await runConsoleQuery(sql)
      onResult?.(
        { ...result, sql, entity: target.entityName, table: target.tableName },
        'push',
      )
    } catch (openError) {
      setError(errorMessage(openError))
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

  // Fetch the next 1000-row page from the database once the revealed rows
  // reach the loaded ones and the true total (rowCount) is larger: the
  // grid shows the real total, and scrolling loads the rest in batches
  // instead of stopping at the first 1,000 rows.
  useEffect(() => {
    if (!queryMode || loadingMoreRef.current || moreExhausted) return
    const sqlText = queryResult.sql
    if (sqlText === undefined || sqlText === '') return
    const total = queryResult.rowCount ?? queryRowsLocal.length
    if (queryRowsLocal.length === 0 || queryRowsLocal.length >= total) return
    if (queryVisibleCount < queryRowsLocal.length) return
    loadingMoreRef.current = true
    setLoadingMore(true)
    const activeResult = queryResult
    runConsoleQuery(sqlText, undefined, queryRowsLocal.length)
      .then((result) => {
        // A newer result replaced this one while the page was in flight -
        // even when it carries the same SQL text (a re-run of the query).
        if (activeResultRef.current !== activeResult) return
        const nextRows = result.rows ?? []
        if (nextRows.length === 0) {
          setMoreExhausted(true)
          return
        }
        updateQueryRows(activeResult, (current) => [...current, ...nextRows])
      })
      .catch((loadError: unknown) => {
        if (activeResultRef.current !== activeResult) return
        setMoreExhausted(true)
        setError(errorMessage(loadError))
      })
      .finally(() => {
        // A replaced result's reset already cleared the loading flag.
        if (activeResultRef.current !== activeResult) return
        loadingMoreRef.current = false
        setLoadingMore(false)
      })
  }, [queryMode, queryResult, queryRowsLocal.length, queryVisibleCount, moreExhausted])

  // Per-row records/identities are memoized: computing them per cell on
  // every render (a Set over the table columns each time) made typing and
  // scrolling lag badly on wide results (98 columns × hundreds of rows).
  const memoColumns = queryMode ? (queryResult.columns ?? []) : []
  const memoPrimaryKeys = queryTable?.primaryKeys ?? NO_KEYS
  const queryRecords = useMemo(
    () => queryRowsLocal.map((row) => recordFromColumns(memoColumns, row)),
    [queryRowsLocal, memoColumns],
  )
  const queryIdentities = useMemo(
    () =>
      queryRecords.map((record) =>
        identityForTableRow(
          { primaryKeys: memoPrimaryKeys, columns: queryTable?.columns ?? NO_COLUMNS },
          memoColumns,
          record,
        ),
      ),
    [queryRecords, queryTable, memoColumns, memoPrimaryKeys],
  )

  // Windowing for the framed grid: mount only the rows around the viewport
  // and fake the rest with spacer height (measured from rendered rows).
  const visibleQueryRows = queryRowsLocal.slice(0, queryVisibleCount)
  const gridViewportHeight = gridScroll.height || 480
  const gridWindowSize =
    Math.ceil(gridViewportHeight / gridRowHeight) + GRID_WINDOW_BUFFER * 2
  const gridMaxStart = Math.max(0, visibleQueryRows.length - gridWindowSize)
  const gridWindowStart = Math.min(
    Math.max(0, Math.floor(gridScroll.top / gridRowHeight) - GRID_WINDOW_BUFFER),
    gridMaxStart,
  )
  const gridWindowEnd = Math.min(
    visibleQueryRows.length,
    gridWindowStart + gridWindowSize,
  )

  // Spacer heights use the measured height of each row where known (rows
  // already visited), falling back to the average estimate elsewhere.
  // Using only the estimate made the spacers shift whenever the estimate
  // changed, so the viewport jumped away from where the user scrolled.
  const spacerHeightFor = (from: number, to: number): number => {
    let sum = 0
    const heights = rowHeightsRef.current
    for (let index = from; index < to; index += 1) {
      sum += heights.get(index) ?? gridRowHeight
    }
    return sum
  }
  const gridTopSpacerHeight = spacerHeightFor(0, gridWindowStart)
  const gridBottomSpacerHeight = spacerHeightFor(
    gridWindowEnd,
    visibleQueryRows.length,
  )

  // Record the measured height of every rendered row (keyed by absolute
  // index) and refine the average estimate for rows not yet visited.
  useEffect(() => {
    const frame = tableScrollRef.current
    if (frame === null) return
    const rows = frame.querySelectorAll<HTMLElement>(
      '.console-result tbody tr:not(.grid-window-spacer):not(.data-new-row)',
    )
    if (rows.length === 0) return
    rows.forEach((row, index) => {
      const height = row.getBoundingClientRect().height
      if (height > 0) rowHeightsRef.current.set(gridWindowStart + index, height)
    })
    if (rowHeightsRef.current.size === 0) return
    let total = 0
    rowHeightsRef.current.forEach((height) => {
      total += height
    })
    const average = total / rowHeightsRef.current.size
    if (average > 10 && Math.abs(average - gridRowHeight) > 0.5) {
      setGridRowHeight(average)
    }
  }, [gridWindowStart, gridWindowEnd, queryResult, gridRowHeight])

  // Full screen: Escape exits, the page behind is locked, and the grid
  // window re-measures its (much taller) viewport.
  useEffect(() => {
    if (!fullscreen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFullscreen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.body.style.overflow = previousOverflow
    }
  }, [fullscreen])

  useEffect(() => {
    const syncGridViewport = () => {
      const frame = tableScrollRef.current
      if (frame === null) return
      setGridScroll((previous) =>
        previous.height === frame.clientHeight && previous.top === frame.scrollTop
          ? previous
          : { top: frame.scrollTop, height: frame.clientHeight },
      )
    }
    syncGridViewport()
    window.addEventListener('resize', syncGridViewport)
    return () => window.removeEventListener('resize', syncGridViewport)
  }, [fullscreen])

  if (databaseName === '') {
    return (
      <section className="panel data-browser">
        <p className="insert-hint">Connect to a database first.</p>
      </section>
    )
  }

  const queryColumnsRaw = memoColumns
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
  // Editable whenever the queried table is known and at least one result
  // column belongs to it (PK key when the PK is in the result, otherwise a
  // whole-row match) — no read-only mode for single-table results.
  const queryEditable =
    queryMode &&
    queryTable !== null &&
    queryGridColumns.some((column) => queryMetaByName.has(column.name.toLowerCase()))
  // True total from the database (may exceed the rows loaded so far; the
  // rest arrive in pages as the grid scrolls).
  const totalQueryRows = queryMode
    ? (queryResult.rowCount ?? queryRowsLocal.length)
    : queryRowsLocal.length
  const selectedQueryRecord =
    selectedRowKey === null
      ? undefined
      : queryRecords.find(
          (_record, index) => queryIdentities[index]?.rowKey === selectedRowKey,
        )

  async function handleConfirmDeleteSelected() {
    if (selectedQueryRecord !== undefined) await confirmDeleteQuery(selectedQueryRecord)
  }

  /**
   * Exports the ENTIRE query result to CSV or Excel with SheetJS (loaded
   * lazily on click so the main bundle stays small). The rows already in
   * the grid are reused (with staged edits applied); any remaining pages
   * are fetched from the database in 1000-row chunks, so the file always
   * contains the true total — not just the first page or the rows the
   * user has scrolled to so far.
   */
  async function handleExport(kind: 'csv' | 'xlsx') {
    if (!queryMode || queryResult.columns === undefined) return
    setExporting(kind)
    setError('')
    setExportNotice('')
    try {
      const XLSX = await import('xlsx')
      const columns = queryColumnsRaw
      const rows = queryRecords.map((record, rowIndex) => {
        const identity = queryIdentities[rowIndex]
        const changes =
          identity === undefined ? {} : (staged[identity.rowKey]?.changes ?? {})
        return columns.map((name) =>
          Object.prototype.hasOwnProperty.call(changes, name)
            ? (changes[name] ?? null)
            : (record[name] ?? null),
        )
      })
      const sqlText = queryResult.sql
      setExportProgress({ value: rows.length, max: Math.max(totalQueryRows, 1) })
      while (sqlText !== undefined && sqlText !== '' && rows.length < totalQueryRows) {
        const page = await runConsoleQuery(sqlText, undefined, rows.length)
        const pageRows = page.rows ?? []
        if (pageRows.length === 0) break
        rows.push(...pageRows)
        setExportProgress({ value: rows.length, max: Math.max(totalQueryRows, 1) })
      }
      const worksheet = XLSX.utils.aoa_to_sheet([columns, ...rows])
      const base = (queryTable?.table ?? queryResult.table ?? 'query-result').replace(
        /[\\/:*?"<>|\s]+/g,
        '-',
      )
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
      const filename = `${base}-${stamp}.${kind}`
      if (kind === 'csv') {
        const csv = `\uFEFF${XLSX.utils.sheet_to_csv(worksheet)}`
        downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), filename)
      } else {
        const workbook = XLSX.utils.book_new()
        XLSX.utils.book_append_sheet(workbook, worksheet, 'Data')
        const bytes = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer
        downloadBlob(
          new Blob([bytes], {
            type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          }),
          filename,
        )
      }
      setExportNotice(
        `Exported ${rows.length} ${rows.length === 1 ? 'row' : 'rows'} to ${filename}.`,
      )
    } catch (exportError) {
      setError(errorMessage(exportError))
    } finally {
      setExporting('')
    }
  }

  const panel = (
    <section className={`panel data-browser${fullscreen ? ' is-fullscreen' : ''}`}>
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
          <button
            type="button"
            className="btn-ghost"
            onClick={() => setFullscreen((current) => !current)}
            aria-pressed={fullscreen}
            title={fullscreen ? 'Exit full screen (Esc)' : 'Expand to full screen'}
          >
            <Icon name={fullscreen ? 'minimize' : 'maximize'} />
            {fullscreen ? 'Exit full screen' : 'Full screen'}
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
              {queryRowsLocal.length < totalQueryRows && ' (scroll down to load more rows)'}
            </p>
            {canGoBack && (
              <button type="button" className="btn-ghost" onClick={onBack}>
                <Icon name="undo" />
                Back
              </button>
            )}
            <BusyButton
              type="button"
              className="btn-ghost"
              onClick={() => void handleExport('csv')}
              disabled={exporting !== ''}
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
              disabled={exporting !== ''}
              busy={exporting === 'xlsx'}
              progress={exportProgress}
              progressLabel="Export Excel progress"
            >
              <Icon name="table" />
              {exporting === 'xlsx' ? 'Exporting...' : 'Export Excel'}
            </BusyButton>
          </div>
          <ResultGrid
            rowNumbers
            framed
            scrollRef={tableScrollRef}
            onScroll={(event) => {
              if (gridScrollRafRef.current !== 0) return
              const { scrollTop, clientHeight } = event.currentTarget
              gridScrollRafRef.current = requestAnimationFrame(() => {
                gridScrollRafRef.current = 0
                // Skip the render while still inside the mounted window —
                // the buffer rows cover small scroll movements.
                setGridScroll((previous) =>
                  previous.height === clientHeight &&
                  Math.abs(scrollTop - previous.top) < gridRowHeight * 2
                    ? previous
                    : { top: scrollTop, height: clientHeight },
                )
              })
            }}
            afterTable={
              <>
                <div aria-hidden="true" style={{ height: gridBottomSpacerHeight }} />
                <div ref={sentinelRef} className="infinite-sentinel" aria-hidden="true" />
              </>
            }
            className="console-result"
            rowNumberOffset={gridWindowStart}
            columns={queryGridColumns}
            rows={visibleQueryRows.slice(gridWindowStart, gridWindowEnd)}
            rowKey={(_row, rowIndex) =>
              queryIdentities[gridWindowStart + rowIndex]?.rowKey ??
              gridWindowStart + rowIndex
            }
            cellClassName={({ rowIndex, column }) => {
              const identity = queryIdentities[gridWindowStart + rowIndex]!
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
            onCellClick={async ({ rowIndex, column }) => {
              const record = queryRecords[gridWindowStart + rowIndex]!
              let association = associationForColumn(
                effectiveAssociations,
                queryTable,
                column.name,
              )
              if (
                association === null &&
                queryEntity !== undefined &&
                fetchedForEntityRef.current !== queryEntity
              ) {
                // Associations for this queried table have not landed yet:
                // load them now so a reference cell opens its popup instead
                // of dropping straight into editing.
                try {
                  const detail = await getEntity(queryEntity)
                  fetchedForEntityRef.current = queryEntity
                  setFetchedAssociations(detail.associations)
                  association = associationForColumn(
                    detail.associations,
                    queryTable,
                    column.name,
                  )
                } catch {
                  association = null
                }
              }
              if (association !== null) {
                void openReferences(record, column.name, association)
                return
              }
              // Plain cells: single click only selects the row (via the row
              // handler); editing starts on double-click.
            }}
            onCellDoubleClick={({ rowIndex, column }) => {
              const identity = queryIdentities[gridWindowStart + rowIndex]!
              setRefPopup(null)
              startCell(column, identity)
            }}
            renderCell={({ rowIndex, column }) => {
              const absoluteIndex = gridWindowStart + rowIndex
              const record = queryRecords[absoluteIndex]!
              const identity = queryIdentities[absoluteIndex]!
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
                    aria-label={`${column.name} row ${absoluteIndex + 1}`}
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
              <>
                {gridWindowStart > 0 && (
                  <tr className="grid-window-spacer" aria-hidden="true">
                    <td
                      colSpan={queryGridColumns.length + 1}
                      style={{ height: gridTopSpacerHeight }}
                    />
                  </tr>
                )}
                {adding && queryTable !== null && (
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
                )}
              </>
            }
            selectedRowKey={selectedRowKey}
            onRowClick={({ rowIndex }) => {
              const identity = queryIdentities[gridWindowStart + rowIndex]!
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
              {` · Showing ${visibleQueryRows.length} of ${totalQueryRows} rows${
                visibleQueryRows.length < queryRowsLocal.length ||
                queryRowsLocal.length < totalQueryRows
                  ? ' — scroll to load more'
                  : ''
              }`}
            </span>
            {loadingMore && (
              <span className="data-footer-loading">Loading more…</span>
            )}
            {saving && <span className="data-footer-loading">Saving…</span>}
            {stagedCount > 0 && (
              <span className="data-footer-pending">
                {stagedCount} unsaved {stagedCount === 1 ? 'change' : 'changes'}
              </span>
            )}
          </div>
        </div>
      )}

      {refPopup !== null &&
        createPortal(
        <div className="ref-overlay" onClick={() => setRefPopup(null)}>
          <div
            ref={popupRef}
            className="ref-popup"
            role="dialog"
            aria-modal="true"
            aria-label="References"
            onClick={(event) => event.stopPropagation()}
            style={{
              ...(popupPos !== null
                ? { left: popupPos.x, top: popupPos.y }
                : { left: '50%', top: '50%', transform: 'translate(-50%, -50%)' }),
              ...(popupSize !== null ? { width: popupSize.w, height: popupSize.h } : {}),
            }}
          >
            <div
              className="ref-head"
              title="Drag to move · Double-click to reset"
              onMouseDown={startPopupDrag}
              onDoubleClick={() => {
                setPopupPos(null)
                setPopupSize(null)
              }}
            >
              <span className="ref-title">
                <Icon name="layers" />
                References
              </span>
              <button
                type="button"
                className="btn-ghost"
                aria-label="Close references"
                onClick={() => setRefPopup(null)}
              >
                <Icon name="x" />
              </button>
            </div>
            <div className="ref-row">
              <label>Reference:</label>
              <span className="ref-name">
                {refPopup.targetEntity !== null
                  ? `${refPopup.targetEntity.tableName} (${refPopup.association?.name ?? refPopup.columnName})`
                  : (refPopup.association?.name ?? refPopup.columnName)}
              </span>
              <button
                type="button"
                className="btn-ghost"
                disabled={refPopup.targetEntity === null}
                onClick={() => void openReferencedTable()}
              >
                Open
              </button>
            </div>
            {refPopup.value === null || refPopup.value === '' ? (
              <p className="insert-hint">No reference value in this cell.</p>
            ) : refLoading ? (
              <p className="insert-hint">Loading reference…</p>
            ) : refError !== '' ? (
              <p className="error-message" role="alert">
                {refError}
              </p>
            ) : refRows !== null ? (
              (refRows.rows?.length ?? 0) > 0 ? (
                <div className="ref-grid">
                  <ResultGrid
                    columns={(refRows.columns ?? []).map((name) => ({ name }))}
                    rows={refRows.rows ?? []}
                  />
                </div>
              ) : (
                <p className="insert-hint">No referenced row found.</p>
              )
            ) : refPopup.targetEntity === null ? (
              <p className="insert-hint">Referenced table not found in the catalog.</p>
            ) : null}
            <div
              className="ref-resize-handle"
              role="separator"
              aria-label="Resize references popup"
              title="Drag to resize"
              tabIndex={0}
              onMouseDown={startPopupResize}
              onKeyDown={(event) => {
                const rect = popupRef.current?.getBoundingClientRect()
                if (rect === undefined) return
                const step = 16
                let next: { w: number; h: number } | null = null
                if (event.key === 'ArrowRight') {
                  next = { w: popupSize?.w ?? rect.width, h: popupSize?.h ?? rect.height }
                  next.w += step
                } else if (event.key === 'ArrowLeft') {
                  next = { w: popupSize?.w ?? rect.width, h: popupSize?.h ?? rect.height }
                  next.w -= step
                } else if (event.key === 'ArrowDown') {
                  next = { w: popupSize?.w ?? rect.width, h: popupSize?.h ?? rect.height }
                  next.h += step
                } else if (event.key === 'ArrowUp') {
                  next = { w: popupSize?.w ?? rect.width, h: popupSize?.h ?? rect.height }
                  next.h -= step
                }
                if (next === null) return
                event.preventDefault()
                setPopupPos({ x: rect.left, y: rect.top })
                setPopupSize({
                  w: Math.min(Math.max(320, next.w), Math.max(360, window.innerWidth - 16)),
                  h: Math.min(Math.max(220, next.h), Math.max(260, window.innerHeight - 16)),
                })
              }}
            />
          </div>
        </div>,
        document.body,
        )}
    </section>
  )

  // Full screen escapes the page's stacking context: home-layout (z-index: 1)
  // otherwise traps this fixed panel below the sticky app header.
  return fullscreen ? createPortal(panel, document.body) : panel
}

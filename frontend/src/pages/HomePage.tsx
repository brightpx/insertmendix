import { Suspense, lazy, useEffect, useRef, useState, type CSSProperties } from 'react'
import {
  connect,
  getEntities,
  getEntity,
  getSavedConnections,
  getSessionStatus,
  onSessionLost,
  saveSavedConnections,
  type AssociationMeta,
  type ConnectionRequest,
  type ConsoleQueryResult,
  type Dialect,
  type EntitySummary,
} from '../api/client'
import { BulkImportPanel } from '../components/BulkImportPanel'
import { ConnectionPanel } from '../components/ConnectionPanel'
import { ConnectionSidebar } from '../components/ConnectionSidebar'
import { DataBrowser } from '../components/DataBrowser'
import { Icon } from '../components/Icon'
import { InsertPanel } from '../components/InsertPanel'
import { PatchPanel } from '../components/PatchPanel'
import { PatchSqlPanel } from '../components/PatchSqlPanel'
import { RowsEditor } from '../components/RowsEditor'
// CodeMirror is the heaviest dependency: load the SQL Console lazily so the
// initial bundle stays small and the shell paints before the editor parses.
const SqlConsole = lazy(() =>
  import('../components/SqlConsole').then((module) => ({ default: module.SqlConsole })),
)
import type { AttributeMeta, RowDraft } from '../types'
import {
  emptyConnection,
  toConnectionRequest,
  type ApplyConnectionRequest,
  type ConnectionFormValue,
  type SavedConnection,
} from '../connectionForm'

/** One error as text, whatever was thrown. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Where older versions kept saved connections in the browser. Read once for
 * migration into the backend file, then removed; the file is not tied to the
 * browser origin, so changing the port no longer loses the list.
 */
const LEGACY_SAVED_CONNECTIONS_KEY = 'insertmendix.savedConnections.v1'

/** Which saved connection was active last, so a refresh can restore it. */
const LAST_CONNECTION_KEY = 'insertmendix.activeConnection.v1'

/** Cached entity catalog so the sidebar paints instantly on reopen. */
const ENTITIES_CACHE_KEY = 'insertmendix.entitiesCache.v1'

function loadCachedEntities(): EntitySummary[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(ENTITIES_CACHE_KEY) ?? 'null')
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (entry): entry is EntitySummary =>
        typeof entry === 'object' &&
        entry !== null &&
        typeof (entry as EntitySummary).entityName === 'string' &&
        typeof (entry as EntitySummary).tableName === 'string',
    )
  } catch {
    return []
  }
}

/** Header font-size control: default 13px (smaller than before), 11–18px range. */
const FONT_SIZE_KEY = 'insertmendix.fontSize.v1'
const DEFAULT_FONT_SIZE = 13
const MIN_FONT_SIZE = 11
const MAX_FONT_SIZE = 18

/** App themes: `dark` (black) is the default, `light` is the alternative. */
export type AppTheme = 'dark' | 'light'
const THEME_KEY = 'insertmendix.theme.v1'

function readTheme(): AppTheme {
  try {
    return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
}

function readFontSize(): number {
  try {
    const saved = Number(localStorage.getItem(FONT_SIZE_KEY))
    return Number.isFinite(saved) && saved >= MIN_FONT_SIZE && saved <= MAX_FONT_SIZE
      ? saved
      : DEFAULT_FONT_SIZE
  } catch {
    return DEFAULT_FONT_SIZE
  }
}

function readLastConnection(): string {
  try {
    return localStorage.getItem(LAST_CONNECTION_KEY) ?? ''
  } catch {
    return ''
  }
}

function writeLastConnection(name: string): void {
  try {
    if (name === '') localStorage.removeItem(LAST_CONNECTION_KEY)
    else localStorage.setItem(LAST_CONNECTION_KEY, name)
  } catch {
    // Storage unavailable: the connection still works for this page.
  }
}

/** Whether a stored value is a saved connection this page can load. */
function isSavedConnection(value: unknown): value is SavedConnection {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as { name?: unknown; value?: unknown }
  if (typeof entry.name !== 'string' || entry.name === '') return false
  if (typeof entry.value !== 'object' || entry.value === null) return false
  const form = entry.value as Partial<ConnectionFormValue>
  return (
    (form.dialect === 'postgres' || form.dialect === 'sqlserver') &&
    typeof form.host === 'string' &&
    typeof form.port === 'string' &&
    typeof form.database === 'string' &&
    typeof form.user === 'string' &&
    typeof form.password === 'string'
  )
}

/** Saved connections from the old localStorage location (for migration only). */
function loadLegacyConnections(): SavedConnection[] {
  try {
    const raw = localStorage.getItem(LEGACY_SAVED_CONNECTIONS_KEY)
    if (raw === null) return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter(isSavedConnection) : []
  } catch {
    return []
  }
}

/**
 * The one page of the app: the panels build up from connecting to inserting.
 * It owns what the panels share - the connected database's name, the selected
 * entity's attributes, the rows being edited and the system user id - so a new
 * connection or entity always starts from an empty editor.
 */
type Workspace = 'insert' | 'data'

export function HomePage() {
  const [workspace, setWorkspace] = useState<Workspace>('data')
  const [databaseName, setDatabaseName] = useState('')
  const [sidebarCollapsed, setSidebarCollapsed] = useState(true)
  const [fontSize, setFontSize] = useState<number>(readFontSize)
  const [theme, setTheme] = useState<AppTheme>(readTheme)

  useEffect(() => {
    try {
      localStorage.setItem(THEME_KEY, theme)
    } catch {
      // Storage unavailable: the theme still applies for this page.
    }
  }, [theme])

  useEffect(() => {
    try {
      localStorage.setItem(FONT_SIZE_KEY, String(fontSize))
    } catch {
      // Storage unavailable: the size still applies for this page.
    }
  }, [fontSize])
  const [dbMenuOpen, setDbMenuOpen] = useState(false)
  const [dialect, setDialect] = useState<Dialect | undefined>(undefined)
  // A SELECT result from the SQL Console, displayed in the Data Browser grid.
  const [queryResult, setQueryResult] = useState<ConsoleQueryResult | null>(null)
  const [resultHistory, setResultHistory] = useState<ConsoleQueryResult[]>([])
  // A generated query (References ▸ Open) placed into the SQL Console box.
  const [consoleQueryRequest, setConsoleQueryRequest] = useState<{
    sql: string
    nonce: number
  } | null>(null)
  const [selectedEntity, setSelectedEntity] = useState('')
  const [attributes, setAttributes] = useState<AttributeMeta[]>([])
  const [associations, setAssociations] = useState<AssociationMeta[]>([])
  const [rows, setRows] = useState<RowDraft[]>([])
  const [systemUserId, setSystemUserId] = useState('')
  const [detailError, setDetailError] = useState('')
  // The connected database's entities, listed in the sidebar's searchable
  // table list; one is selected at a time to drive the rows editor.
  const [entities, setEntities] = useState<EntitySummary[]>(loadCachedEntities)

  // Keep the cached catalog fresh for the next open (revalidation on connect
  // replaces it with the database's current list anyway).
  useEffect(() => {
    if (entities.length === 0) return
    try {
      localStorage.setItem(ENTITIES_CACHE_KEY, JSON.stringify(entities))
    } catch {
      // Quota/full storage: the next connect refetches regardless.
    }
  }, [entities])
  // Saved connections live in the backend's JSON file (data/connections.json),
  // so they survive reloads and port/origin changes. The page loads the file
  // once (merging any old localStorage list into it), then writes the whole
  // list back after every add/edit/delete.
  const [savedConnections, setSavedConnections] = useState<SavedConnection[]>([])
  const [connectionsLoaded, setConnectionsLoaded] = useState(false)
  const [applyRequest, setApplyRequest] = useState<ApplyConnectionRequest | null>(null)
  const requestNonce = useRef(0)
  const restoreAttempted = useRef(false)
  // Captured once on mount: a refresh with a remembered connection restores it.
  const [restoreTarget] = useState(readLastConnection)
  const [editingName, setEditingName] = useState('')

  useEffect(() => {
    let cancelled = false
    const legacy = loadLegacyConnections()
    getSavedConnections()
      .then((stored) => {
        if (cancelled) return
        // Merge rather than replace: a connection saved while this first read
        // was still in flight must not be overwritten by the older file list.
        setSavedConnections((current) => {
          const merged: SavedConnection[] = [...stored]
          for (const entry of [...legacy, ...current]) {
            if (!merged.some((existing) => existing.name === entry.name)) merged.push(entry)
          }
          return merged
        })
        setConnectionsLoaded(true)
        if (legacy.length > 0) {
          try {
            localStorage.removeItem(LEGACY_SAVED_CONNECTIONS_KEY)
          } catch {
            // Storage unavailable: the file still has the migrated entries.
          }
        }
      })
      .catch(() => {
        if (cancelled) return
        // Backend unreachable: fall back to any legacy list until it returns.
        setSavedConnections((current) => {
          const merged: SavedConnection[] = [...legacy]
          for (const entry of current) {
            if (!merged.some((existing) => existing.name === entry.name)) merged.push(entry)
          }
          return merged
        })
        setConnectionsLoaded(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!connectionsLoaded) return
    saveSavedConnections(savedConnections).catch(() => {
      // Backend temporarily unavailable: the in-memory list still works.
    })
  }, [connectionsLoaded, savedConnections])
  // The connection popup starts closed (a page refresh must not pop it up);
  // the sidebar's Add button opens it, and connecting closes it again.
  const [connectionOpen, setConnectionOpen] = useState(false)
  const [activeConnectionName, setActiveConnectionName] = useState('')

  // The selected entity's detail is read whenever the selection changes; a
  // late answer for a previous entity is dropped instead of applied.
  useEffect(() => {
    if (selectedEntity === '') {
      return
    }
    let cancelled = false
    getEntity(selectedEntity)
      .then((detail) => {
        if (cancelled) return
        setAttributes(detail.attributes)
        setAssociations(detail.associations)
        setDetailError('')
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setAttributes([])
        setAssociations([])
        setDetailError(errorMessage(error))
      })
    return () => {
      cancelled = true
    }
  }, [selectedEntity])

  /** Drops the connected UI when the backend no longer holds this session. */
  function handleDisconnected() {
    setDbMenuOpen(false)
    setDatabaseName('')
    setQueryResult(null)
    setResultHistory([])
    setDialect(undefined)
    setActiveConnectionName('')
    setEntities([])
    setSelectedEntity('')
    setAttributes([])
    setAssociations([])
    setRows([])
    setSystemUserId('')
    setDetailError('')
  }

  function handleConnected(connection: ConnectionRequest, name?: string) {
    // A new connection means a new session: drop everything from the old one,
    // and hide the form behind the compact connected state.
    setDbMenuOpen(false)
    setDatabaseName(connection.database)
    setQueryResult(null)
    setResultHistory([])
    setDialect(connection.dialect)
    setActiveConnectionName(name ?? '')
    if (name !== undefined && name !== '') writeLastConnection(name)
    setEditingName('')
    setConnectionOpen(false)
    setSelectedEntity('')
    setAttributes([])
    setAssociations([])
    setRows([])
    setSystemUserId('')
    setDetailError('')
  }

  // ANY API call that comes back "Not connected" means the backend session is
  // gone (for example after a backend restart): clear the stale Connected UI.
  useEffect(() => onSessionLost(() => handleDisconnected()), [])

  // Poll the session status (and check when the window regains focus) so a
  // dropped connection updates the sidebar even before the next action.
  useEffect(() => {
    if (databaseName === '') return
    let cancelled = false
    const checkSession = () => {
      if (document.hidden) return
      getSessionStatus()
        .then((status) => {
          if (!cancelled && !status.connected) handleDisconnected()
        })
        .catch(() => {
          // Backend temporarily unreachable: the next check settles it.
        })
    }
    void checkSession()
    const timer = window.setInterval(checkSession, 3000)
    const onVisibilityChange = () => {
      if (!document.hidden) checkSession()
    }
    window.addEventListener('focus', checkSession)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener('focus', checkSession)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
    // handleDisconnected only touches stable state setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [databaseName])

  // Default connection on load: the last used connection. Reuse the same
  // backend session (its id survives in sessionStorage) when it is still
  // open, otherwise reconnect from the saved connections file. When no
  // last-used name was recorded for this origin, fall back to the most
  // recently saved connection. Failures retry a few times (backend may
  // still be starting) instead of staying disconnected for good.
  useEffect(() => {
    if (!connectionsLoaded || restoreAttempted.current) return
    const targetName =
      restoreTarget !== '' ? restoreTarget : (savedConnections.at(-1)?.name ?? '')
    if (targetName === '') {
      restoreAttempted.current = true
      return
    }
    const entry = savedConnections.find((saved) => saved.name === targetName)
    if (entry === undefined) {
      restoreAttempted.current = true
      return
    }
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    const restore = async () => {
      attempts += 1
      try {
        const status = await getSessionStatus()
        if (cancelled) return
        const database = status.database ?? entry.value.database
        if (status.connected && database !== '') {
          const loaded = await getEntities()
          if (cancelled) return
          setDatabaseName(database)
          setDialect(entry.value.dialect)
          setActiveConnectionName(entry.name)
          writeLastConnection(entry.name)
          setEntities(loaded)
          setConnectionOpen(false)
          const first = loaded.find((entity) => !entity.specialization)
          if (first !== undefined) handleEntitySelected(first.entityName)
          restoreAttempted.current = true
          return
        }
        const request = toConnectionRequest(entry.value)
        const loaded = await connect(request)
        if (cancelled) return
        handleConnected(request, entry.name)
        setEntities(loaded)
        const first = loaded.find((entity) => !entity.specialization)
        if (first !== undefined) handleEntitySelected(first.entityName)
        restoreAttempted.current = true
      } catch {
        if (!cancelled && attempts < 4) {
          timer = setTimeout(() => void restore(), 1200 * attempts)
        } else if (!cancelled) {
          // Could not restore: stay disconnected; Connect now still works.
          restoreAttempted.current = true
        }
      }
    }
    void restore()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
    // Runs once the saved connections list first finishes loading.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionsLoaded, savedConnections, restoreTarget])

  /** Makes the sidebar/detail follow the table a result came from. */
  function syncEntityForResult(result: ConsoleQueryResult) {
    if (result.entity !== undefined && result.entity !== selectedEntity) {
      setSelectedEntity(result.entity)
      setAttributes([])
      setAssociations([])
      setRows([])
      setDetailError('')
    }
  }

  /**
   * A console SELECT result: show it in the grid, and make the Data
   * Browser follow the queried table. Navigating (References ▸ Open)
   * pushes the current result onto the history so Back returns to it;
   * Add-row refreshes replace in place.
   */
  function handleQueryResult(
    result: ConsoleQueryResult,
    nav: 'push' | 'replace' = 'push',
  ) {
    if (nav === 'push' && queryResult !== null) {
      setResultHistory((history) => [...history.slice(-19), queryResult])
    }
    setQueryResult(result)
    syncEntityForResult(result)
  }

  function handleGoBack() {
    const previous = resultHistory.at(-1)
    if (previous === undefined) return
    setResultHistory(resultHistory.slice(0, -1))
    setQueryResult(previous)
    syncEntityForResult(previous)
  }

  function handleEntitySelected(entityName: string) {
    // Picking a table to browse leaves any console query result behind.
    setQueryResult(null)
    setResultHistory([])
    setSelectedEntity(entityName)
    // Rows belong to one entity's attribute shape; never carry them across.
    setAttributes([])
    setAssociations([])
    setRows([])
    setDetailError('')
  }

  function nextNonce(): number {
    requestNonce.current += 1
    return requestNonce.current
  }

  function handleAddConnection() {
    setEditingName('')
    setConnectionOpen(true)
    setApplyRequest({ value: emptyConnection(), name: '', nonce: nextNonce(), connect: false })
  }

  function handleEditSaved(entry: SavedConnection) {
    setEditingName(entry.name)
    setConnectionOpen(true)
    setApplyRequest({ value: entry.value, name: entry.name, nonce: nextNonce(), connect: false })
  }

  function handleConnectSaved(entry: SavedConnection) {
    setEditingName('')
    setApplyRequest({ value: entry.value, name: entry.name, nonce: nextNonce(), connect: true })
  }

  /** Auto-saves a tested connection, replacing the entry being edited. */
  function handleAutoSave(entry: SavedConnection) {
    setSavedConnections((current) => [
      ...current.filter((saved) => saved.name !== entry.name && saved.name !== editingName),
      entry,
    ])
  }

  function handleCancelAdd() {
    setEditingName('')
    setConnectionOpen(false)
  }

  function handleRemoveSaved(name: string) {
    setSavedConnections((current) => current.filter((entry) => entry.name !== name))
    if (name === activeConnectionName) {
      setActiveConnectionName('')
    }
    if (name === readLastConnection()) writeLastConnection('')
  }

  // The topbar database menu closes on Escape or a click anywhere outside it.
  useEffect(() => {
    if (!dbMenuOpen) return
    function onPointerDown(event: MouseEvent) {
      const target = event.target as HTMLElement | null
      if (target?.closest('.current-db-switcher') === null || target === null) {
        setDbMenuOpen(false)
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setDbMenuOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [dbMenuOpen])

  const activeEntry = savedConnections.find((entry) => entry.name === activeConnectionName)
  const activeDialect = activeEntry?.value.dialect ?? dialect
  const currentDbLabel =
    databaseName === ''
      ? 'Not connected'
      : activeEntry !== undefined
        ? `${databaseName} · ${activeDialect === 'sqlserver' ? 'SQL Server' : 'PostgreSQL'} · ${activeEntry.value.host}:${activeEntry.value.port}`
        : databaseName

  return (
    <div
      className="app-shell"
      data-theme={theme}
      style={{ '--app-font-size': `${fontSize}px` } as CSSProperties}
    >
      <header className="app-topbar">
        <div className="topbar-left">
          <button
            type="button"
            className="sidebar-toggle"
            aria-expanded={!sidebarCollapsed}
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            onClick={() => setSidebarCollapsed((value) => !value)}
          >
            <Icon name="panel-left" />
          </button>
          <span className="app-brand">insertmendix</span>
        </div>
        <div className="topbar-right">
          <div className="current-db-switcher">
            <button
              type="button"
              className={
                databaseName === ''
                  ? 'current-db-chip is-disconnected'
                  : 'current-db-chip is-connected'
              }
              title={currentDbLabel}
              aria-label={`Current database: ${databaseName === '' ? 'Not connected' : databaseName}. Choose a database`}
              aria-haspopup="listbox"
              aria-expanded={dbMenuOpen}
              onClick={() => setDbMenuOpen((open) => !open)}
            >
              <Icon name="database" />
              <strong>{databaseName === '' ? 'Not connected' : databaseName}</strong>
              {databaseName !== '' && activeEntry !== undefined && (
                <span>
                  {activeDialect === 'sqlserver' ? 'SQL Server' : 'PostgreSQL'} ·{' '}
                  {activeEntry.value.host}:{activeEntry.value.port}
                </span>
              )}
              <Icon name="chevron-down" />
            </button>
            {dbMenuOpen && (
              <div className="current-db-menu" role="listbox" aria-label="Saved connections">
                {savedConnections.length === 0 ? (
                  <div className="current-db-empty">No saved connections yet</div>
                ) : (
                  savedConnections.map((entry) => {
                    const isActive = entry.name === activeConnectionName && databaseName !== ''
                    return (
                      <button
                        key={entry.name}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        className={
                          isActive ? 'current-db-option is-active' : 'current-db-option'
                        }
                        onClick={() => {
                          setDbMenuOpen(false)
                          if (!isActive) handleConnectSaved(entry)
                        }}
                      >
                        <span className="current-db-option-text">
                          <strong>{entry.name}</strong>
                          <span>
                            {entry.value.dialect === 'sqlserver' ? 'SQL Server' : 'PostgreSQL'}{' '}
                            · {entry.value.host}:{entry.value.port} · {entry.value.database}
                          </span>
                        </span>
                        {isActive && <span className="active-badge">Connected</span>}
                      </button>
                    )
                  })
                )}
                <button
                  type="button"
                  className="current-db-add"
                  onClick={() => {
                    setDbMenuOpen(false)
                    handleAddConnection()
                  }}
                >
                  <Icon name="plus" />
                  Add connection
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            className="theme-toggle-btn"
            aria-label={theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'}
            title={theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'}
            onClick={() => setTheme((value) => (value === 'light' ? 'dark' : 'light'))}
          >
            <Icon name={theme === 'light' ? 'moon' : 'sun'} />
          </button>
          <div className="font-size-control">
            <button
              type="button"
              className="font-size-btn"
              aria-label="Decrease font size"
              disabled={fontSize <= MIN_FONT_SIZE}
              onClick={() => setFontSize((value) => Math.max(MIN_FONT_SIZE, value - 1))}
            >
              A-
            </button>
            <span className="font-size-value" aria-label={`Font size: ${fontSize}px`}>
              {fontSize}px
            </span>
            <button
              type="button"
              className="font-size-btn"
              aria-label="Increase font size"
              disabled={fontSize >= MAX_FONT_SIZE}
              onClick={() => setFontSize((value) => Math.min(MAX_FONT_SIZE, value + 1))}
            >
              A+
            </button>
          </div>
          <nav className="app-menu" aria-label="Main menu">
          <button
            type="button"
            className={workspace === 'insert' ? 'is-active' : ''}
            aria-pressed={workspace === 'insert'}
            onClick={() => setWorkspace('insert')}
          >
            <Icon name="zap" />
            Insert
          </button>
          <button
            type="button"
            className={workspace === 'data' ? 'is-active' : ''}
            aria-pressed={workspace === 'data'}
            onClick={() => setWorkspace('data')}
          >
            <Icon name="table" />
            Data Browser
          </button>
          </nav>
        </div>
      </header>
      <div className="home-layout">
        <div className={sidebarCollapsed ? 'sidebar-collapsed' : 'sidebar-open'}>
          <ConnectionSidebar
            savedConnections={savedConnections}
            activeName={activeConnectionName}
            entities={entities}
            selectedEntity={selectedEntity}
            onAddConnection={handleAddConnection}
            onEdit={handleEditSaved}
            onConnectNow={handleConnectSaved}
            onRemove={handleRemoveSaved}
            onSelectEntity={handleEntitySelected}
          />
        </div>
        <main className={`home-page${workspace === 'data' ? ' workspace-data' : ''}`}>
          <ConnectionPanel
            onConnected={handleConnected}
            onEntitySelected={handleEntitySelected}
            onEntitiesChange={setEntities}
            showForm={connectionOpen}
            onCancelAdd={handleCancelAdd}
            asModal
            savedConnections={savedConnections}
            onSavedConnectionsChange={setSavedConnections}
            applyRequest={applyRequest}
            editingName={editingName}
            onTestSucceeded={handleAutoSave}
          />

          {workspace === 'insert' && (
            <>
              <header className="page-header">
                <h1>insertmendix</h1>
                <p>Connect to a Mendix database and pick an entity to work with.</p>
              </header>

              {selectedEntity !== '' && (
                <PatchPanel entity={selectedEntity} databaseName={databaseName} />
              )}

              {databaseName !== '' && <PatchSqlPanel databaseName={databaseName} />}

              {detailError !== '' && (
                <section className="panel" aria-label="Entity error">
                  <p className="error-message" role="alert">
                    {detailError}
                  </p>
                </section>
              )}

              {selectedEntity !== '' && (
                <>
                  <RowsEditor
                    attributes={attributes}
                    associations={associations}
                    rows={rows}
                    onChange={setRows}
                  />
                  <InsertPanel
                    entity={selectedEntity}
                    attributes={attributes}
                    rows={rows}
                    databaseName={databaseName}
                    systemUserId={systemUserId}
                  />
                  <BulkImportPanel
                    key={selectedEntity}
                    entity={selectedEntity}
                    databaseName={databaseName}
                    systemUserId={systemUserId}
                  />
                </>
              )}
            </>
          )}

          {workspace === 'data' && (
            <>
              <Suspense
                fallback={
                  <section className="panel sql-console">
                    <h2>SQL Console</h2>
                    <p className="insert-hint">Loading SQL Console…</p>
                  </section>
                }
              >
                <SqlConsole
                  databaseName={databaseName}
                  entities={entities}
                  dialect={dialect}
                  theme={theme}
                  externalQuery={consoleQueryRequest}
                  onResult={handleQueryResult}
                />
              </Suspense>
              <DataBrowser
                databaseName={databaseName}
                queryResult={queryResult}
                onResult={handleQueryResult}
                canGoBack={resultHistory.length > 0}
                onBack={handleGoBack}
                onOpenQuery={(sql) =>
                  setConsoleQueryRequest({ sql, nonce: nextNonce() })
                }
                associations={associations}
                entities={entities}
                dialect={dialect}
              />
            </>
          )}
        </main>
      </div>
    </div>
  )
}

import { useEffect, useRef, useState } from 'react'
import {
  getEntity,
  getSessionStatus,
  onSessionLost,
  type AssociationMeta,
  type ConnectionRequest,
  type EntitySummary,
} from '../api/client'
import { BulkImportPanel } from '../components/BulkImportPanel'
import { ConnectionPanel } from '../components/ConnectionPanel'
import { ConnectionSidebar } from '../components/ConnectionSidebar'
import { InsertPanel } from '../components/InsertPanel'
import { PatchPanel } from '../components/PatchPanel'
import { PatchSqlPanel } from '../components/PatchSqlPanel'
import { RowsEditor } from '../components/RowsEditor'
import type { AttributeMeta, RowDraft } from '../types'
import {
  emptyConnection,
  type ApplyConnectionRequest,
  type ConnectionFormValue,
  type SavedConnection,
} from '../connectionForm'

/** One error as text, whatever was thrown. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Where saved connections persist on this machine, across page reloads. */
const SAVED_CONNECTIONS_KEY = 'insertmendix.savedConnections.v1'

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

/** The saved connections from storage, or none when there are none (yet). */
function loadSavedConnections(): SavedConnection[] {
  try {
    const raw = localStorage.getItem(SAVED_CONNECTIONS_KEY)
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
export function HomePage() {
  const [databaseName, setDatabaseName] = useState('')
  const [selectedEntity, setSelectedEntity] = useState('')
  const [attributes, setAttributes] = useState<AttributeMeta[]>([])
  const [associations, setAssociations] = useState<AssociationMeta[]>([])
  const [rows, setRows] = useState<RowDraft[]>([])
  const [systemUserId, setSystemUserId] = useState('')
  const [detailError, setDetailError] = useState('')
  // The connected database's entities, listed in the sidebar's searchable
  // table list; one is selected at a time to drive the rows editor.
  const [entities, setEntities] = useState<EntitySummary[]>([])
  // Saved connections live here so the sidebar shares them with the form,
  // and persist on this machine so they survive a reload. A connection is
  // saved automatically after a successful test or connect; Delete removes
  // it from the sidebar and from storage.
  const [savedConnections, setSavedConnections] = useState<SavedConnection[]>(loadSavedConnections)
  const [applyRequest, setApplyRequest] = useState<ApplyConnectionRequest | null>(null)
  const requestNonce = useRef(0)
  const [editingName, setEditingName] = useState('')

  useEffect(() => {
    try {
      localStorage.setItem(SAVED_CONNECTIONS_KEY, JSON.stringify(savedConnections))
    } catch {
      // Storage full or unavailable: the in-memory list still works.
    }
  }, [savedConnections])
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
    setDatabaseName('')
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
    setDatabaseName(connection.database)
    setActiveConnectionName(name ?? '')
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
    window.addEventListener('focus', checkSession)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener('focus', checkSession)
    }
    // handleDisconnected only touches stable state setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [databaseName])

  function handleEntitySelected(entityName: string) {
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
  }

  return (
    <div className="home-layout">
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
      <main className="home-page">
        <header className="page-header">
          <h1>insertmendix</h1>
          <p>Connect to a Mendix database and pick an entity to work with.</p>
        </header>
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
      </main>
    </div>
  )
}

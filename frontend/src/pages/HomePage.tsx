import { useEffect, useState } from 'react'
import { getEntity, type AssociationMeta, type ConnectionRequest } from '../api/client'
import { BulkImportPanel } from '../components/BulkImportPanel'
import { ConnectionPanel } from '../components/ConnectionPanel'
import { ConnectionSidebar } from '../components/ConnectionSidebar'
import { InsertPanel } from '../components/InsertPanel'
import { PatchPanel } from '../components/PatchPanel'
import { PatchSqlPanel } from '../components/PatchSqlPanel'
import { RowsEditor } from '../components/RowsEditor'
import type { AttributeMeta, RowDraft } from '../types'
import type { ApplyConnectionRequest, SavedConnection } from '../connectionForm'

/** One error as text, whatever was thrown. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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
  // Saved connections live here so the sidebar shares them with the form.
  // In-memory only: credentials never leave the page session.
  const [savedConnections, setSavedConnections] = useState<SavedConnection[]>([])
  const [applyRequest, setApplyRequest] = useState<ApplyConnectionRequest | null>(null)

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

  function handleConnected(connection: ConnectionRequest) {
    // A new connection means a new session: drop everything from the old one.
    setDatabaseName(connection.database)
    setSelectedEntity('')
    setAttributes([])
    setAssociations([])
    setRows([])
    setSystemUserId('')
    setDetailError('')
  }

  function handleEntitySelected(entityName: string) {
    setSelectedEntity(entityName)
    // Rows belong to one entity's attribute shape; never carry them across.
    setAttributes([])
    setAssociations([])
    setRows([])
    setDetailError('')
  }

  function handleUseSaved(entry: SavedConnection) {
    setApplyRequest({ value: entry.value, name: entry.name, nonce: Date.now(), connect: false })
  }

  function handleConnectSaved(entry: SavedConnection) {
    setApplyRequest({ value: entry.value, name: entry.name, nonce: Date.now(), connect: true })
  }

  function handleRemoveSaved(name: string) {
    setSavedConnections((current) => current.filter((entry) => entry.name !== name))
  }

  return (
    <div className="home-layout">
      <ConnectionSidebar
        savedConnections={savedConnections}
        onUse={handleUseSaved}
        onConnectNow={handleConnectSaved}
        onRemove={handleRemoveSaved}
      />
      <main className="home-page">
        <header className="page-header">
          <h1>insertmendix</h1>
          <p>Connect to a Mendix database and pick an entity to work with.</p>
        </header>
        <ConnectionPanel
          onConnected={handleConnected}
          onEntitySelected={handleEntitySelected}
          savedConnections={savedConnections}
          onSavedConnectionsChange={setSavedConnections}
          applyRequest={applyRequest}
        />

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
          <PatchPanel entity={selectedEntity} databaseName={databaseName} />
          </>
        )}
      </main>
    </div>
  )
}

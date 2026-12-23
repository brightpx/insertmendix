import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import {
  connect,
  testConnection,
  type ConnectionRequest,
  type EntitySummary,
} from '../api/client'
import {
  emptyConnection,
  toConnectionRequest,
  type ApplyConnectionRequest,
  type ConnectionFormValue,
  type SavedConnection,
} from '../connectionForm'
import { ConnectionFields } from './ConnectionFields'
import { EntitySelect } from './EntitySelect'

interface ConnectionPanelProps {
  /** Called after a successful connect with the request that opened the session. */
  onConnected?: (connection: ConnectionRequest) => void
  /** Called when the selected entity changes; the empty string when the picker resets. */
  onEntitySelected?: (entityName: string) => void
  /**
   * The connections saved for reuse in the sidebar. When omitted the panel
   * keeps its own list (how the standalone tests use it).
   */
  savedConnections?: SavedConnection[]
  /** Replaces the saved list, held by the page so the sidebar shares it. */
  onSavedConnectionsChange?: (saved: SavedConnection[]) => void
  /** A sidebar click asking this form to load a saved connection. */
  applyRequest?: ApplyConnectionRequest | null
}

/** The saved entry's label: the typed name, or the database when none was given. */
function savedName(name: string, value: ConnectionFormValue): string {
  return name.trim() !== '' ? name.trim() : value.database.trim()
}

/**
 * The connection page: the form for adding a connection. Test Connection
 * proves the settings reach the database without opening a session; Connect
 * opens the session and saves the connection for reuse in the sidebar.
 * Everything lives only in this page's state - the password is never stored
 * or persisted anywhere else.
 */
export function ConnectionPanel({
  onConnected,
  onEntitySelected,
  savedConnections,
  onSavedConnectionsChange,
  applyRequest,
}: ConnectionPanelProps) {
  const headingId = useId()
  const nameFieldId = useId()
  const [connection, setConnection] = useState(emptyConnection)
  const [name, setName] = useState('')
  const [internalSaved, setInternalSaved] = useState<SavedConnection[]>([])
  const saved = savedConnections ?? internalSaved
  const appliedNonce = useRef(0)
  const [entities, setEntities] = useState<EntitySummary[]>([])
  const [selectedEntity, setSelectedEntity] = useState('')
  const [error, setError] = useState('')
  const [testResult, setTestResult] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [testing, setTesting] = useState(false)

  /** Any edit invalidates the last test verdict: it described other settings. */
  function updateConnection(value: ConnectionFormValue) {
    setConnection(value)
    setTestResult('')
  }

  function selectEntity(entityName: string) {
    setSelectedEntity(entityName)
    onEntitySelected?.(entityName)
  }

  function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  /** Opens the session for one set of settings and shows its entities. */
  async function openConnection(value: ConnectionFormValue): Promise<boolean> {
    setConnecting(true)
    setError('')
    setTestResult('')
    setEntities([])
    // A connect attempt starts over: whatever was picked before is gone.
    selectEntity('')
    try {
      const request = toConnectionRequest(value)
      const connected = await connect(request)
      setEntities(connected)
      onConnected?.(request)
      const firstSelectable = connected.find((entity) => !entity.specialization)
      if (firstSelectable !== undefined) {
        selectEntity(firstSelectable.entityName)
      }
      return true
    } catch (connectError) {
      setError(errorText(connectError))
      return false
    } finally {
      setConnecting(false)
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const label = savedName(name, connection)
    const opened = await openConnection(connection)
    if (opened && label !== '') {
      const next = [...saved.filter((entry) => entry.name !== label), { name: label, value: connection }]
      if (onSavedConnectionsChange !== undefined) {
        onSavedConnectionsChange(next)
      } else {
        setInternalSaved(next)
      }
    }
  }

  async function handleTest() {
    setTesting(true)
    setError('')
    setTestResult('')
    try {
      await testConnection(toConnectionRequest(connection))
      setTestResult(
        `Connection successful: ${connection.host}:${connection.port}/${connection.database}`,
      )
    } catch (testError) {
      setError(errorText(testError))
    } finally {
      setTesting(false)
    }
  }

  function handleCancel() {
    setConnection(emptyConnection())
    setName('')
    setError('')
    setTestResult('')
  }

  // A sidebar click loads the saved settings into this form (and connects
  // when asked). The nonce guard keeps one click from applying twice.
  useEffect(() => {
    if (applyRequest == null || applyRequest.nonce === appliedNonce.current) {
      return
    }
    appliedNonce.current = applyRequest.nonce
    setConnection(applyRequest.value)
    setName(applyRequest.name)
    setTestResult('')
    setError('')
    if (applyRequest.connect) {
      void openConnection(applyRequest.value)
    }
    // openConnection reads only its argument and stable setters by design.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyRequest])

  const busy = connecting || testing

  return (
    <section className="panel connection-panel" aria-labelledby={headingId}>
      <h2 id={headingId}>Connection</h2>

      <h3>Add connection</h3>
      <form className="connection-form" onSubmit={handleSubmit}>
        <div className="form-field">
          <label htmlFor={nameFieldId}>Name</label>
          <input
            id={nameFieldId}
            value={name}
            placeholder="e.g. mxloan (defaults to the database name)"
            onChange={(event) => setName(event.target.value)}
          />
        </div>

        <ConnectionFields value={connection} onChange={updateConnection} grouped />

        <div className="connection-actions">
          <button type="button" onClick={handleTest} disabled={busy}>
            {testing ? 'Testing...' : 'Test Connection'}
          </button>
          <span className="spacer" />
          <button type="button" onClick={handleCancel} disabled={busy}>
            Cancel
          </button>
          <button type="submit" disabled={busy}>
            {connecting ? 'Connecting...' : 'Connect'}
          </button>
        </div>
      </form>

      {testResult !== '' && (
        <p className="success-message" role="status">
          {testResult}
        </p>
      )}
      {error !== '' && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}

      {entities.length > 0 && (
        <EntitySelect entities={entities} value={selectedEntity} onChange={selectEntity} />
      )}
    </section>
  )
}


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
import { BusyButton } from './BusyButton'
import { Icon } from './Icon'
import { ConnectionFields } from './ConnectionFields'

interface ConnectionPanelProps {
  /**
   * Called after a successful connect with the request that opened the
   * session and the saved name it connected under (when known).
   */
  onConnected?: (connection: ConnectionRequest, name?: string) => void
  /** Called when the selected entity changes; the empty string when it resets. */
  onEntitySelected?: (entityName: string) => void
  /**
   * Called with the connected database's entities (the sidebar's table list)
   * after a successful connect, and with an empty list when a new attempt
   * starts or fails.
   */
  onEntitiesChange?: (entities: EntitySummary[]) => void
  /**
   * Whether the add-connection form is shown. The page hides it once a
   * connection is open and shows it again from the sidebar's Add button.
   * Defaults to shown (the standalone form).
   */
  showForm?: boolean
  /** Cancel/close was pressed: the page hides the popup. */
  onCancelAdd?: () => void
  /**
   * Render the form as a centered popup over a backdrop (the page mode).
   * The standalone panel (tests) keeps the plain in-page card.
   */
  asModal?: boolean
  /**
   * The connections saved for reuse in the sidebar. When omitted the panel
   * keeps its own list (how the standalone tests use it).
   */
  savedConnections?: SavedConnection[]
  /** Replaces the saved list, held by the page so the sidebar shares it. */
  onSavedConnectionsChange?: (saved: SavedConnection[]) => void
  /** A sidebar click asking this form to load a saved connection. */
  applyRequest?: ApplyConnectionRequest | null
  /**
   * The saved entry the form is editing, when it was opened with Edit: a
   * successful save replaces that entry even if the name changed.
   */
  editingName?: string
  /** A successful test: the page auto-saves the connection to the sidebar. */
  onTestSucceeded?: (entry: SavedConnection) => void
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
  onEntitiesChange,
  showForm = true,
  onCancelAdd,
  asModal = false,
  savedConnections,
  onSavedConnectionsChange,
  applyRequest,
  editingName,
  onTestSucceeded,
}: ConnectionPanelProps) {
  const headingId = useId()
  const nameFieldId = useId()
  const [connection, setConnection] = useState(emptyConnection)
  const [name, setName] = useState('')
  const [internalSaved, setInternalSaved] = useState<SavedConnection[]>([])
  const saved = savedConnections ?? internalSaved
  const appliedNonce = useRef(0)
  const [error, setError] = useState('')
  const [testResult, setTestResult] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [testing, setTesting] = useState(false)

  /** Any edit invalidates the last test verdict: it described other settings. */
  function updateConnection(value: ConnectionFormValue) {
    setConnection(value)
    setTestResult('')
  }

  function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  /** Opens the session for one set of settings and hands its entities to the sidebar. */
  async function openConnection(value: ConnectionFormValue, label?: string): Promise<boolean> {
    setConnecting(true)
    setError('')
    setTestResult('')
    onEntitiesChange?.([])
    // A connect attempt starts over: whatever was picked before is gone.
    onEntitySelected?.('')
    try {
      const request = toConnectionRequest(value)
      const connected = await connect(request)
      onEntitiesChange?.(connected)
      onConnected?.(request, label)
      const firstSelectable = connected.find((entity) => !entity.specialization)
      if (firstSelectable !== undefined) {
        onEntitySelected?.(firstSelectable.entityName)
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
    const opened = await openConnection(connection, label)
    if (opened && label !== '') {
      const next = [
        ...saved.filter((entry) => entry.name !== label && entry.name !== editingName),
        { name: label, value: connection },
      ]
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
      const label = savedName(name, connection)
      if (label !== '') {
        onTestSucceeded?.({ name: label, value: connection })
      }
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
    onCancelAdd?.()
  }

  // Escape closes the popup, like any dialog.
  useEffect(() => {
    if (!asModal) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') handleCancel()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
    // handleCancel only touches stable setters and the optional callback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asModal])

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
      void openConnection(applyRequest.value, applyRequest.name)
    }
    // openConnection reads only its argument and stable setters by design.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyRequest])

  const busy = connecting || testing

  // Connected and not adding: nothing of the connection card stays in the
  // page. The tables live in the sidebar and the form in a popup the sidebar's
  // Add button opens.
  if (!showForm) {
    return error !== '' ? (
      <p className="error-message" role="alert">
        {error}
      </p>
    ) : null
  }

  const panel = (
    <section
      className={
        asModal ? 'panel connection-panel connection-modal-card' : 'panel connection-panel'
      }
      aria-labelledby={headingId}
    >
      {asModal && (
        <button
          type="button"
          className="modal-close"
          aria-label="Close connection popup"
          onClick={handleCancel}
        >
          <Icon name="x" />
        </button>
      )}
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
          <BusyButton
            type="button"
            onClick={handleTest}
            disabled={busy}
            busy={testing}
            progressLabel="Test connection progress"
          >
            <Icon name="activity" />
            {testing ? 'Testing...' : 'Test Connection'}
          </BusyButton>
          <span className="spacer" />
          <button type="button" onClick={handleCancel} disabled={busy}>
            <Icon name="x" />
            Cancel
          </button>
          <BusyButton
            type="submit"
            disabled={busy}
            busy={connecting}
            progressLabel="Connect progress"
          >
            <Icon name="plug" />
            {connecting ? 'Connecting...' : 'Connect'}
          </BusyButton>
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
    </section>
  )

  if (!asModal) {
    return panel
  }

  return (
    <>
      <div className="connection-backdrop" onClick={handleCancel} />
      {panel}
    </>
  )
}


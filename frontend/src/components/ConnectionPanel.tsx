import { useState, type FormEvent } from 'react'
import { connect, type EntitySummary } from '../api/client'
import { emptyConnection, toConnectionRequest } from '../connectionForm'
import { ConnectionFields } from './ConnectionFields'
import { EntitySelect } from './EntitySelect'

/**
 * The connection form: collects the database settings, posts them once, and
 * feeds the entity picker with what the backend found. The password is only
 * ever held in this component's state - it is never stored anywhere else.
 */
export function ConnectionPanel() {
  const [connection, setConnection] = useState(emptyConnection)
  const [entities, setEntities] = useState<EntitySummary[]>([])
  const [selectedEntity, setSelectedEntity] = useState('')
  const [error, setError] = useState('')
  const [connecting, setConnecting] = useState(false)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setConnecting(true)
    setError('')
    setEntities([])
    setSelectedEntity('')
    try {
      const connected = await connect(toConnectionRequest(connection))
      setEntities(connected)
      const firstSelectable = connected.find((entity) => !entity.specialization)
      if (firstSelectable !== undefined) {
        setSelectedEntity(firstSelectable.entityName)
      }
    } catch (connectError) {
      setError(connectError instanceof Error ? connectError.message : String(connectError))
    } finally {
      setConnecting(false)
    }
  }

  return (
    <section className="panel connection-panel" aria-labelledby="connection-heading">
      <h2 id="connection-heading">Connection</h2>
      <form className="connection-form" onSubmit={handleSubmit}>
        <ConnectionFields value={connection} onChange={setConnection} />

        <button type="submit" disabled={connecting}>
          Connect
        </button>
      </form>

      {error !== '' && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}

      {entities.length > 0 && (
        <EntitySelect entities={entities} value={selectedEntity} onChange={setSelectedEntity} />
      )}
    </section>
  )
}

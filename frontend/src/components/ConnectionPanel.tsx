import { useState, type FormEvent } from 'react'
import { connect, type Dialect, type EntitySummary } from '../api/client'
import { EntitySelect } from './EntitySelect'

const DEFAULT_PORTS: Record<Dialect, string> = {
  postgres: '5432',
  sqlserver: '1433',
}

/**
 * The connection form: collects the database settings, posts them once, and
 * feeds the entity picker with what the backend found. The password is only
 * ever held in this component's state - it is never stored anywhere else.
 */
export function ConnectionPanel() {
  const [dialect, setDialect] = useState<Dialect>('postgres')
  const [host, setHost] = useState('localhost')
  const [port, setPort] = useState(DEFAULT_PORTS.postgres)
  const [database, setDatabase] = useState('')
  const [user, setUser] = useState('')
  const [password, setPassword] = useState('')
  const [schema, setSchema] = useState('')
  const [entities, setEntities] = useState<EntitySummary[]>([])
  const [selectedEntity, setSelectedEntity] = useState('')
  const [error, setError] = useState('')
  const [connecting, setConnecting] = useState(false)

  function handleDialectChange(nextDialect: Dialect) {
    // Move the port along only while it is still the previous dialect's default.
    setPort((current) => (current === DEFAULT_PORTS[dialect] ? DEFAULT_PORTS[nextDialect] : current))
    setDialect(nextDialect)
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setConnecting(true)
    setError('')
    setEntities([])
    setSelectedEntity('')
    try {
      const connected = await connect({
        dialect,
        host,
        port: Number(port),
        database,
        user,
        password,
        ...(schema.trim() === '' ? {} : { schema: schema.trim() }),
      })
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
        <div className="form-field">
          <label htmlFor="connection-dialect">Dialect</label>
          <select
            id="connection-dialect"
            value={dialect}
            onChange={(event) => handleDialectChange(event.target.value as Dialect)}
          >
            <option value="postgres">PostgreSQL</option>
            <option value="sqlserver">SQL Server</option>
          </select>
        </div>

        <div className="form-field">
          <label htmlFor="connection-host">Host</label>
          <input
            id="connection-host"
            value={host}
            onChange={(event) => setHost(event.target.value)}
            required
          />
        </div>

        <div className="form-field">
          <label htmlFor="connection-port">Port</label>
          <input
            id="connection-port"
            type="number"
            min={1}
            max={65535}
            value={port}
            onChange={(event) => setPort(event.target.value)}
            required
          />
        </div>

        <div className="form-field">
          <label htmlFor="connection-database">Database</label>
          <input
            id="connection-database"
            value={database}
            onChange={(event) => setDatabase(event.target.value)}
            required
          />
        </div>

        <div className="form-field">
          <label htmlFor="connection-user">User</label>
          <input
            id="connection-user"
            value={user}
            onChange={(event) => setUser(event.target.value)}
            required
          />
        </div>

        <div className="form-field">
          <label htmlFor="connection-password">Password</label>
          <input
            id="connection-password"
            type="password"
            autoComplete="off"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </div>

        <div className="form-field">
          <label htmlFor="connection-schema">Schema (optional)</label>
          <input
            id="connection-schema"
            value={schema}
            onChange={(event) => setSchema(event.target.value)}
          />
        </div>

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

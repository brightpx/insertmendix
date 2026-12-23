import { useId } from 'react'
import { DEFAULT_PORTS, type ConnectionFormValue } from '../connectionForm'
import type { Dialect } from '../api/client'

interface ConnectionFieldsProps {
  value: ConnectionFormValue
  onChange: (value: ConnectionFormValue) => void
  /**
   * Prefix for the field labels, so two connection forms on one page (the
   * main connection and the staging one) stay distinguishable.
   */
  labelPrefix?: string
  /**
   * Group the inputs into Server / Authentication / Settings sections, like a
   * desktop connection dialog. The labels stay the same either way.
   */
  grouped?: boolean
}

/**
 * The connection inputs shared by the connection panel and the staging
 * connection in the insert panel. Fully controlled and stateless: the
 * credentials only ever live in the caller's state, never here.
 */
export function ConnectionFields({ value, onChange, labelPrefix = '', grouped = false }: ConnectionFieldsProps) {
  const id = useId()

  function update(patch: Partial<ConnectionFormValue>) {
    onChange({ ...value, ...patch })
  }

  function changeDialect(dialect: Dialect) {
    // Move the port along only while it is still the previous dialect's default.
    const port = value.port === DEFAULT_PORTS[value.dialect] ? DEFAULT_PORTS[dialect] : value.port
    update({ dialect, port })
  }

  const dialectField = (
    <div className="form-field">
      <label htmlFor={`${id}-dialect`}>{labelPrefix}Dialect</label>
      <select
        id={`${id}-dialect`}
        value={value.dialect}
        onChange={(event) => changeDialect(event.target.value as Dialect)}
      >
        <option value="postgres">PostgreSQL</option>
        <option value="sqlserver">SQL Server</option>
      </select>
    </div>
  )

  const hostField = (
    <div className="form-field">
      <label htmlFor={`${id}-host`}>{labelPrefix}Host</label>
      <input
        id={`${id}-host`}
        value={value.host}
        onChange={(event) => update({ host: event.target.value })}
        required
      />
    </div>
  )

  const portField = (
    <div className="form-field">
      <label htmlFor={`${id}-port`}>{labelPrefix}Port</label>
      <input
        id={`${id}-port`}
        type="number"
        min={1}
        max={65535}
        value={value.port}
        onChange={(event) => update({ port: event.target.value })}
        required
      />
    </div>
  )

  const databaseField = (
    <div className="form-field">
      <label htmlFor={`${id}-database`}>{labelPrefix}Database</label>
      <input
        id={`${id}-database`}
        value={value.database}
        onChange={(event) => update({ database: event.target.value })}
        required
      />
    </div>
  )

  const userField = (
    <div className="form-field">
      <label htmlFor={`${id}-user`}>{labelPrefix}User</label>
      <input
        id={`${id}-user`}
        value={value.user}
        onChange={(event) => update({ user: event.target.value })}
        required
      />
    </div>
  )

  const passwordField = (
    <div className="form-field">
      <label htmlFor={`${id}-password`}>{labelPrefix}Password</label>
      <input
        id={`${id}-password`}
        type="password"
        autoComplete="off"
        value={value.password}
        onChange={(event) => update({ password: event.target.value })}
      />
    </div>
  )

  const schemaField = (
    <div className="form-field">
      <label htmlFor={`${id}-schema`}>{labelPrefix}Schema (optional)</label>
      <input
        id={`${id}-schema`}
        value={value.schema}
        onChange={(event) => update({ schema: event.target.value })}
      />
    </div>
  )

  if (!grouped) {
    return (
      <>
        {dialectField}
        {hostField}
        {portField}
        {databaseField}
        {userField}
        {passwordField}
        {schemaField}
      </>
    )
  }

  return (
    <>
      <fieldset className="connection-group">
        <legend>Server</legend>
        {dialectField}
        <div className="form-row">
          {hostField}
          {portField}
        </div>
        {databaseField}
      </fieldset>
      <fieldset className="connection-group">
        <legend>Authentication</legend>
        {userField}
        {passwordField}
      </fieldset>
      <fieldset className="connection-group">
        <legend>Settings</legend>
        {schemaField}
      </fieldset>
    </>
  )
}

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
}

/**
 * The connection inputs shared by the connection panel and the staging
 * connection in the insert panel. Fully controlled and stateless: the
 * credentials only ever live in the caller's state, never here.
 */
export function ConnectionFields({ value, onChange, labelPrefix = '' }: ConnectionFieldsProps) {
  const id = useId()

  function update(patch: Partial<ConnectionFormValue>) {
    onChange({ ...value, ...patch })
  }

  function changeDialect(dialect: Dialect) {
    // Move the port along only while it is still the previous dialect's default.
    const port = value.port === DEFAULT_PORTS[value.dialect] ? DEFAULT_PORTS[dialect] : value.port
    update({ dialect, port })
  }

  return (
    <>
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

      <div className="form-field">
        <label htmlFor={`${id}-host`}>{labelPrefix}Host</label>
        <input
          id={`${id}-host`}
          value={value.host}
          onChange={(event) => update({ host: event.target.value })}
          required
        />
      </div>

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

      <div className="form-field">
        <label htmlFor={`${id}-database`}>{labelPrefix}Database</label>
        <input
          id={`${id}-database`}
          value={value.database}
          onChange={(event) => update({ database: event.target.value })}
          required
        />
      </div>

      <div className="form-field">
        <label htmlFor={`${id}-user`}>{labelPrefix}User</label>
        <input
          id={`${id}-user`}
          value={value.user}
          onChange={(event) => update({ user: event.target.value })}
          required
        />
      </div>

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

      <div className="form-field">
        <label htmlFor={`${id}-schema`}>{labelPrefix}Schema (optional)</label>
        <input
          id={`${id}-schema`}
          value={value.schema}
          onChange={(event) => update({ schema: event.target.value })}
        />
      </div>
    </>
  )
}

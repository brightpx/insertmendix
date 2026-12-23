import type { ConnectionRequest, Dialect } from './api/client'

/**
 * The connection form's editable values. The port stays a string while it is
 * typed; {@link toConnectionRequest} turns it into the API's number.
 */
export interface ConnectionFormValue {
  dialect: Dialect
  host: string
  port: string
  database: string
  user: string
  password: string
  schema: string
}

/** Each dialect's default port. */
export const DEFAULT_PORTS: Record<Dialect, string> = {
  postgres: '5432',
  sqlserver: '1433',
}

/** A fresh form value: localhost on PostgreSQL, everything else empty. */
export function emptyConnection(): ConnectionFormValue {
  return {
    dialect: 'postgres',
    host: 'localhost',
    port: DEFAULT_PORTS.postgres,
    database: '',
    user: '',
    password: '',
    schema: '',
  }
}

/** One connection saved for reuse in this page session (never persisted). */
export interface SavedConnection {
  name: string
  value: ConnectionFormValue
}

/** Asks the connection panel to load a saved connection into its form. */
export interface ApplyConnectionRequest {
  value: ConnectionFormValue
  name: string
  /** Changes on every click, so re-applying the same entry still fires. */
  nonce: number
  /** Connect right after loading, instead of only filling the form. */
  connect: boolean
}

/** The one-line summary of a saved connection, without its password. */
export function savedSummary(value: ConnectionFormValue): string {
  const dialect = value.dialect === 'sqlserver' ? 'SQL Server' : 'PostgreSQL'
  const schema = value.schema.trim() !== '' ? ` · schema ${value.schema.trim()}` : ''
  return `${dialect} · ${value.host}:${value.port} · ${value.database} · ${value.user}${schema}`
}

/** The API request for a form value; the optional schema is omitted when blank. */
export function toConnectionRequest(value: ConnectionFormValue): ConnectionRequest {
  return {
    dialect: value.dialect,
    host: value.host,
    port: Number(value.port),
    database: value.database,
    user: value.user,
    password: value.password,
    ...(value.schema.trim() === '' ? {} : { schema: value.schema.trim() }),
  }
}

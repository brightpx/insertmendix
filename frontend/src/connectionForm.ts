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

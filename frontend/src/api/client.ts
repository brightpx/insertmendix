/** The API lives under /api; Vite proxies it to the backend in development. */
const API_BASE = '/api'

export type Dialect = 'postgres' | 'sqlserver'

/** The connection form's values. Credentials live only in memory. */
export interface ConnectionRequest {
  dialect: Dialect
  host: string
  port: number
  database: string
  user: string
  password: string
  schema?: string
}

/** One entity as listed by the backend catalog. */
export interface EntitySummary {
  entityName: string
  tableName: string
  specialization: boolean
}

interface ConnectResponse {
  ok: true
  entities: EntitySummary[]
}

/**
 * The backend keys its in-memory connection pool on this header. The id is
 * generated once per page load and kept in a module variable - never in
 * localStorage or a cookie - so closing the tab forgets the session.
 */
let sessionId: string | undefined

function currentSessionId(): string {
  sessionId ??= crypto.randomUUID()
  return sessionId
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'x-session-id': currentSessionId(),
      ...init.headers,
    },
  })
  const body: unknown = await response.json().catch(() => undefined)
  if (!response.ok) {
    const message =
      typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string'
        ? body.error
        : `Request failed with status ${response.status}`
    throw new Error(message)
  }
  return body as T
}

/** Opens the database for this session and returns the entities it contains. */
export async function connect(connection: ConnectionRequest): Promise<EntitySummary[]> {
  const response = await request<ConnectResponse>('/connect', {
    method: 'POST',
    body: JSON.stringify(connection),
  })
  return response.entities
}

/** Lists the entities of the database this session is connected to. */
export function getEntities(): Promise<EntitySummary[]> {
  return request<EntitySummary[]>('/entities')
}

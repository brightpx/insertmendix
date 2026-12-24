import type { AttributeMeta } from '../types'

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
 * The backend keys its in-memory connection pool on this header. The id lives
 * in sessionStorage for the tab, so a page refresh keeps the same backend
 * session (the connection is still open); closing the tab forgets it.
 */
const SESSION_ID_KEY = 'insertmendix.sessionId'

function readSessionId(): string | undefined {
  try {
    return sessionStorage.getItem(SESSION_ID_KEY) ?? undefined
  } catch {
    return undefined
  }
}

function writeSessionId(value: string | undefined): void {
  try {
    if (value === undefined) sessionStorage.removeItem(SESSION_ID_KEY)
    else sessionStorage.setItem(SESSION_ID_KEY, value)
  } catch {
    // Storage unavailable: the in-memory id still works for this page.
  }
}

let sessionId: string | undefined = readSessionId()

function currentSessionId(): string {
  if (sessionId === undefined) {
    sessionId = crypto.randomUUID()
    writeSessionId(sessionId)
  }
  return sessionId
}

/** Listeners told when the backend reports this session is no longer connected. */
const sessionLostListeners = new Set<() => void>()

/**
 * Subscribes to "Not connected" reports from the backend (for example after a
 * backend restart emptied its in-memory sessions). Returns an unsubscribe.
 */
export function onSessionLost(listener: () => void): () => void {
  sessionLostListeners.add(listener)
  return () => {
    sessionLostListeners.delete(listener)
  }
}

function notifySessionLost(): void {
  // The old session id is dead; the next connect starts a fresh one.
  sessionId = undefined
  writeSessionId(undefined)
  for (const listener of sessionLostListeners) listener()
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
    if (response.status === 409 && message === 'Not connected') {
      notifySessionLost()
    }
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

/** Tests a connection without opening a session for it. */
export function testConnection(connection: ConnectionRequest): Promise<{ ok: true }> {
  return request<{ ok: true }>('/connect/test', {
    method: 'POST',
    body: JSON.stringify(connection),
  })
}

/** A saved connection as the backend file stores it (port stays a form string). */
export interface SavedConnectionRecord {
  name: string
  value: {
    dialect: Dialect
    host: string
    port: string
    database: string
    user: string
    password: string
    schema: string
  }
}

/** Reads the connections saved on the backend machine (independent of port/origin). */
export function getSavedConnections(): Promise<SavedConnectionRecord[]> {
  return request<{ connections: SavedConnectionRecord[] }>('/connections').then(
    (response) => response.connections,
  )
}

/** Replaces the saved connections file with this list. */
export function saveSavedConnections(connections: SavedConnectionRecord[]): Promise<void> {
  return request<{ connections: SavedConnectionRecord[] }>('/connections', {
    method: 'PUT',
    body: JSON.stringify({ connections }),
  }).then(() => undefined)
}

/** Whether the backend still holds an open database for this session. */
export function getSessionStatus(): Promise<{ connected: boolean; database?: string }> {
  return request<{ connected: boolean; database?: string }>('/session')
}

/** Lists the entities of the database this session is connected to. */
export function getEntities(): Promise<EntitySummary[]> {
  return request<EntitySummary[]>('/entities')
}

/** One association as the entity detail reports it. */
export interface AssociationMeta {
  name: string
  /** 1 = stored as a column, 2 = stored in a junction table. */
  storage: 1 | 2
  table: string
  parentColumn: string
  childColumn: string
  /** The FK column on this entity's table; empty when there is nothing to edit. */
  column: string
}

/** Everything the UI needs for one entity (`GET /api/entities/:name`). */
export interface EntityDetail {
  attributes: AttributeMeta[]
  associations: AssociationMeta[]
  /** Decimal strings: 64-bit values survive JSON as text. */
  shortId: string
  objectSequence: string
}

/** Reads one entity's attributes, associations and id source. */
export function getEntity(entityName: string): Promise<EntityDetail> {
  return request<EntityDetail>(`/entities/${encodeURIComponent(entityName)}`)
}

/** One System.User as the picker lists it. */
export interface SystemUserSummary {
  /** The Mendix object id as a decimal string (64-bit values survive JSON as text). */
  id: string
  name: string
}

/** One lazy page of System users. */
export interface SystemUserPage {
  users: SystemUserSummary[]
  hasMore: boolean
}

/** Searches the app's System users by name or id, one page at a time. */
export function searchSystemUsers(
  search: string,
  limit = 20,
  offset = 0,
): Promise<SystemUserPage> {
  const params = new URLSearchParams({
    search,
    limit: String(limit),
    offset: String(offset),
  })
  return request<SystemUserPage>(`/system-users?${params.toString()}`)
}

/** One row's values: attribute name -> text value (the rows editor drops its keys). */
export type RowValues = Record<string, string>

/** The advisory SQL preview: statements, their parameters and the ids they would use. */
export interface SqlPreview {
  /** The statements in execution order, each with placeholders numbered from 1. */
  sql: string
  /** The values for the placeholders, flattened in statement order. */
  params: unknown[]
  /** The ids the preview would insert (decimal strings: ids are 64-bit). */
  ids: string[]
}

/** Builds the SQL a direct insert would run, without writing anything. */
export function previewSql(
  entity: string,
  rows: RowValues[],
  systemUserId?: string,
): Promise<SqlPreview> {
  return request<SqlPreview>('/sql/preview', {
    method: 'POST',
    body: JSON.stringify({
      entity,
      rows,
      ...(systemUserId === undefined || systemUserId === '' ? {} : { systemUserId }),
    }),
  })
}

/** What a completed direct insert wrote. */
export interface InsertResult {
  inserted: number
  ids: string[]
}

/** One queued direct insert's state, as polled from the backend queue. */
export interface InsertJobSnapshot {
  id: string
  status: 'queued' | 'running' | 'done' | 'error'
  totalRows: number
  processedRows: number
  inserted?: number
  ids?: string[]
  error?: string
}

/** Queues the rows for direct insert; returns the job to poll. */
export function queueInsertRows(
  entity: string,
  rows: RowValues[],
  systemUserId: string,
  confirmDatabaseName: string,
): Promise<{ jobId: string; totalRows: number }> {
  return request<{ jobId: string; totalRows: number }>('/insert/queue', {
    method: 'POST',
    body: JSON.stringify({ entity, rows, systemUserId, confirmDatabaseName }),
  })
}

/** Reads one queued insert job's current progress/result. */
export function getInsertJob(jobId: string): Promise<InsertJobSnapshot> {
  return request<InsertJobSnapshot>(`/insert/queue/${encodeURIComponent(jobId)}`)
}

/** Inserts the rows directly; the database name must be typed to confirm. */
export function insertRows(
  entity: string,
  rows: RowValues[],
  systemUserId: string,
  confirmDatabaseName: string,
): Promise<InsertResult> {
  return request<InsertResult>('/insert', {
    method: 'POST',
    body: JSON.stringify({ entity, rows, systemUserId, confirmDatabaseName }),
  })
}

/** The staging table a set of rows was written to. */
export interface StageResult {
  table: string
  rows: number
}

/** (Re)creates the staging table for the entity and writes the rows into it. */
export function stageRows(
  staging: ConnectionRequest,
  entity: string,
  rows: RowValues[],
): Promise<StageResult> {
  return request<StageResult>('/stage', {
    method: 'POST',
    body: JSON.stringify({ staging, entity, rows }),
  })
}

/** What the mxcli import script needs: the staging side plus the Mendix target. */
export interface MxcliRequest {
  staging: ConnectionRequest
  entity: string
  /** The import target in the Mendix model, "Module.Entity". */
  mendixEntity: string
  /** The Mendix project (.mpr) mxcli runs against. */
  projectPath: string
}

/** Builds the `import from` MDL for the rows staged in the staging database. */
export function mxcliScript(requestBody: MxcliRequest): Promise<{ mdl: string }> {
  return request<{ mdl: string }>('/mxcli/script', {
    method: 'POST',
    body: JSON.stringify(requestBody),
  })
}

/** What the mxcli process reported; a non-zero exit code is a result, not an error. */
export interface MxcliRunResult {
  exitCode: number
  output: string
}

/** Runs the generated import script with mxcli. */
export function mxcliRun(requestBody: MxcliRequest): Promise<MxcliRunResult> {
  return request<MxcliRunResult>('/mxcli/run', {
    method: 'POST',
    body: JSON.stringify(requestBody),
  })
}

/** One flagged row from the patch preview. */
export interface PatchPreviewRow {
  /** The stored id (a decimal string: ids are 64-bit). */
  id: string
  /** Why it was flagged: wrong-short-id, duplicate or undecodable. */
  problems: string[]
  /**
   * The valid id the patch proposes, or null when the stored value is not a
   * number - the backend refuses those instead of guessing.
   */
  newId: string | null
}

/** The read-only scan of an entity table's ids. */
export interface PatchPreview {
  /** Rows read from the entity table. */
  checked: number
  invalid: PatchPreviewRow[]
}

/** Scans the entity table for invalid Mendix ids; never writes. */
export function previewPatch(entity: string): Promise<PatchPreview> {
  return request<PatchPreview>('/patch/preview', {
    method: 'POST',
    body: JSON.stringify({ entity }),
  })
}

/** What a completed patch wrote. */
export interface PatchResult {
  patched: number
}

/** Repairs the invalid ids; the database name must be typed to confirm. */
export function runPatch(entity: string, confirmDatabaseName: string): Promise<PatchResult> {
  return request<PatchResult>('/patch/run', {
    method: 'POST',
    body: JSON.stringify({ entity, confirmDatabaseName }),
  })
}

/** One old id replaced in an uploaded SQL file, with the object it belongs to. */
export interface SqlPatchMapping {
  entity: string
  oldId: string
  newId: string
}

/** The corrected SQL file and everything that was changed in it. */
export interface SqlPatchResult {
  patchedSql: string
  mapping: SqlPatchMapping[]
  /** Statements that were passed through unchanged. */
  unparsed: number
}

/** Validates and repairs the Mendix ids in an uploaded SQL file; never writes. */
export function patchSqlFile(sql: string): Promise<SqlPatchResult> {
  return request<SqlPatchResult>('/sql/patch', {
    method: 'POST',
    body: JSON.stringify({ sql }),
  })
}

/** What executing the patched file ran. */
export interface SqlPatchRunResult {
  executed: number
}

/** Runs the patched SQL in one transaction; the database name must be typed to confirm. */
export function runPatchedSql(
  sql: string,
  confirmDatabaseName: string,
): Promise<SqlPatchRunResult> {
  return request<SqlPatchRunResult>('/sql/patch/run', {
    method: 'POST',
    body: JSON.stringify({ sql, confirmDatabaseName }),
  })
}

/** What a bulk preview found in an uploaded .sql file for the selected entity. */
export interface BulkPreview {
  entity: string
  table: string
  rowCount: number
  /** Attribute/association names the file's columns mapped to, in file order. */
  mappedColumns: string[]
  /** Columns dropped because the import regenerates them (id and managed columns). */
  ignoredColumns: string[]
  /** Statements skipped: other tables' INSERTs and non-INSERT statements. */
  skippedStatements: number
  /** The first rows as they would be inserted (new ids are not assigned yet). */
  sampleRows: RowValues[]
}

/** A downloadable `.sql` template for the selected entity. */
export interface BulkTemplate {
  entity: string
  table: string
  filename: string
  sql: string
}

/** Builds the INSERT template for the entity from the connected database; never writes. */
export function bulkTemplate(entity: string): Promise<BulkTemplate> {
  return request<BulkTemplate>('/bulk/template', {
    method: 'POST',
    body: JSON.stringify({ entity }),
  })
}

/** Queues a bulk import; returns the job to poll for row progress. */
export function queueBulkImport(
  entity: string,
  sql: string,
  systemUserId: string,
  confirmDatabaseName: string,
): Promise<{ jobId: string; totalRows: number }> {
  return request<{ jobId: string; totalRows: number }>('/bulk/import/queue', {
    method: 'POST',
    body: JSON.stringify({ entity, sql, systemUserId, confirmDatabaseName }),
  })
}

/** Reads one queued bulk import job's progress/result. */
export function getBulkImportJob(jobId: string): Promise<InsertJobSnapshot> {
  return request<InsertJobSnapshot>(`/bulk/import/queue/${encodeURIComponent(jobId)}`)
}

/** Reads one page of an uploaded .sql file's INSERTs for the entity; never writes. */
export function previewBulkImport(
  entity: string,
  sql: string,
  offset = 0,
  limit = 50,
): Promise<BulkPreview> {
  return request<BulkPreview>('/bulk/preview', {
    method: 'POST',
    body: JSON.stringify({ entity, sql, offset, limit }),
  })
}

/** What a completed bulk import wrote. */
export interface BulkImportResult {
  inserted: number
}

/**
 * Bulk-imports the file's INSERTs for the entity with fresh Mendix ids;
 * the database name must be typed to confirm.
 */
export function importBulkSql(
  entity: string,
  sql: string,
  systemUserId: string,
  confirmDatabaseName: string,
): Promise<BulkImportResult> {
  return request<BulkImportResult>('/bulk/import', {
    method: 'POST',
    body: JSON.stringify({ entity, sql, systemUserId, confirmDatabaseName }),
  })
}

/** One queued helper job with arbitrary result payload and step/row progress. */
export interface ProgressJobSnapshot<T> {
  id: string
  status: 'queued' | 'running' | 'done' | 'error'
  total: number
  processed: number
  result?: T
  error?: string
}

/** Queues writing rows to the staging database. */
export function queueStageRows(
  staging: ConnectionRequest,
  entity: string,
  rows: RowValues[],
): Promise<{ jobId: string; totalRows: number }> {
  return request<{ jobId: string; totalRows: number }>('/stage/queue', {
    method: 'POST',
    body: JSON.stringify({ staging, entity, rows }),
  })
}

/** Reads a queued staging job's progress/result. */
export function getStageJob(jobId: string): Promise<ProgressJobSnapshot<StageResult>> {
  return request<ProgressJobSnapshot<StageResult>>(`/stage/queue/${encodeURIComponent(jobId)}`)
}

/** Queues the patch-table repair; returns the job to poll. */
export function queuePatchTable(
  entity: string,
  confirmDatabaseName: string,
): Promise<{ jobId: string; totalRows: number }> {
  return request<{ jobId: string; totalRows: number }>('/patch/run/queue', {
    method: 'POST',
    body: JSON.stringify({ entity, confirmDatabaseName }),
  })
}

/** Reads a queued patch-table job's progress/result. */
export function getPatchTableJob(jobId: string): Promise<ProgressJobSnapshot<PatchResult>> {
  return request<ProgressJobSnapshot<PatchResult>>(`/patch/run/queue/${encodeURIComponent(jobId)}`)
}

/** Queues checking/patching an uploaded SQL file. */
export function queuePatchSqlFile(sql: string): Promise<{ jobId: string; totalRows: number }> {
  return request<{ jobId: string; totalRows: number }>('/sql/patch/queue', {
    method: 'POST',
    body: JSON.stringify({ sql }),
  })
}

/** Reads a queued SQL-file patch job's progress/result. */
export function getPatchSqlJob(jobId: string): Promise<ProgressJobSnapshot<SqlPatchResult>> {
  return request<ProgressJobSnapshot<SqlPatchResult>>(`/sql/patch/queue/${encodeURIComponent(jobId)}`)
}

/** Queues executing the patched SQL file. */
export function queueRunPatchedSql(
  sql: string,
  confirmDatabaseName: string,
): Promise<{ jobId: string; totalRows: number }> {
  return request<{ jobId: string; totalRows: number }>('/sql/patch/run/queue', {
    method: 'POST',
    body: JSON.stringify({ sql, confirmDatabaseName }),
  })
}

/** Reads a queued patched-SQL execution job's progress/result. */
export function getPatchSqlRunJob(jobId: string): Promise<ProgressJobSnapshot<SqlPatchRunResult>> {
  return request<ProgressJobSnapshot<SqlPatchRunResult>>(
    `/sql/patch/run/queue/${encodeURIComponent(jobId)}`,
  )
}

/** One physical column of a table in the Data Browser. */
export interface ConsoleColumn {
  name: string
  dataType: string
  nullable: boolean
  primaryKey: boolean
}

export interface ConsoleTable {
  entity: string
  table: string
  columns: ConsoleColumn[]
  primaryKeys: string[]
}

export interface ConsoleRowsPage extends ConsoleTable {
  page: number
  pageSize: number
  total: number
  rows: Record<string, string | null>[]
}

export interface ConsoleRowKey {
  [column: string]: string | null
}

/** Reads a table's physical columns and primary key. */
export function getConsoleTable(entity: string): Promise<ConsoleTable> {
  return request<ConsoleTable>('/console/table', {
    method: 'POST',
    body: JSON.stringify({ entity }),
  })
}

/** Reads one page of rows, optionally sorted and filtered across all columns. */
export function getConsoleRows(
  entity: string,
  options: { page?: number; pageSize?: number; sort?: string; dir?: 'asc' | 'desc'; search?: string } = {},
): Promise<ConsoleRowsPage> {
  return request<ConsoleRowsPage>('/console/rows', {
    method: 'POST',
    body: JSON.stringify({ entity, ...options }),
  })
}

/** Updates one row, identified by its primary key values. */
export function updateConsoleRow(
  entity: string,
  key: ConsoleRowKey,
  changes: Record<string, string>,
): Promise<{ updated: number }> {
  return request<{ updated: number }>('/console/row/update', {
    method: 'POST',
    body: JSON.stringify({ entity, key, changes }),
  })
}

/** Inserts one row from column values (empty values are left out). */
export function insertConsoleRow(
  entity: string,
  values: Record<string, string>,
): Promise<{ inserted: number }> {
  return request<{ inserted: number }>('/console/row/insert', {
    method: 'POST',
    body: JSON.stringify({ entity, values }),
  })
}

/** Deletes one row, identified by its primary key values. */
export function deleteConsoleRow(
  entity: string,
  key: ConsoleRowKey,
): Promise<{ deleted: number }> {
  return request<{ deleted: number }>('/console/row/delete', {
    method: 'POST',
    body: JSON.stringify({ entity, key }),
  })
}

export interface ConsoleQueryResult {
  kind: 'select' | 'write'
  columns?: string[]
  rows?: (string | null)[][]
  rowCount?: number
  truncated?: boolean
  affected?: number
  durationMs: number
  /** The entity the query reads from, when it resolves to one catalog table. */
  entity?: string
  table?: string
  /** The SQL text that produced this result (attached by the SQL Console). */
  sql?: string
  /** Database notices (PostgreSQL NOTICE/WARNING) formatted like psql. */
  notices?: string[]
}

/**
 * Runs one SQL statement; writes need the connected database's name typed.
 * `offset` fetches a later 1000-row page of a SELECT result (the Data
 * Browser requests these as the grid scrolls past the loaded rows).
 */
export function runConsoleQuery(
  sql: string,
  confirmDatabaseName?: string,
  offset?: number,
): Promise<ConsoleQueryResult> {
  return request<ConsoleQueryResult>('/console/query', {
    method: 'POST',
    body: JSON.stringify({
      sql,
      ...(confirmDatabaseName === undefined || confirmDatabaseName === ''
        ? {}
        : { confirmDatabaseName }),
      ...(offset === undefined || offset === 0 ? {} : { offset }),
    }),
  })
}

/** Commits several rows' staged cell changes in one backend transaction. */
export function commitConsoleChanges(
  entity: string,
  updates: { key: ConsoleRowKey; changes: Record<string, string> }[],
): Promise<{ updated: number; cells: number }> {
  return request<{ updated: number; cells: number }>('/console/commit', {
    method: 'POST',
    body: JSON.stringify({ entity, updates }),
  })
}

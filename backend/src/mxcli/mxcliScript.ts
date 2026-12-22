import type { ConnectionConfig } from '../db/MendixDb';
import { type Dialect, quoteIdent } from '../sql/dialect';

/** Rows per `import from` batch: one commit in the Mendix app every 500 rows. */
export const IMPORT_BATCH_SIZE = 500;

/** One MDL identifier, double-quoted with its quote character doubled. */
function mdlIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** One MDL string literal, single-quoted with its quote character doubled. */
function mdlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * The DSN mxcli connects to the staging database with: the driver's URL
 * scheme plus the credentials. User and password are percent-encoded, so an
 * `@`, `:` or `/` inside a password cannot change the URL's shape.
 *
 * PostgreSQL takes the database as the URL path; the SQL Server driver
 * (go-mssqldb) takes it as a `database` query parameter.
 */
export function mxcliDsn(config: ConnectionConfig): string {
  const user = encodeURIComponent(config.user);
  const password = encodeURIComponent(config.password);
  const database = encodeURIComponent(config.database);
  if (config.dialect === 'postgres') {
    return `postgres://${user}:${password}@${config.host}:${config.port}/${database}`;
  }
  return `sqlserver://${user}:${password}@${config.host}:${config.port}?database=${database}`;
}

/** Everything the import script names: the staging side and the Mendix side. */
export interface MxcliScriptInput {
  /** The staging database the rows were written to. */
  staging: ConnectionConfig;
  /** The staging table, as {@link stageRows} returned it. */
  table: string;
  /** The staging columns, in the attribute order to import them. */
  columns: string[];
  /** The Mendix entity to create the rows in, e.g. `MyModule.Customer`. */
  mendixEntity: string;
}

/** The SQL driver name mxcli expects for a dialect. */
function driver(dialect: Dialect): string {
  return dialect === 'postgres' ? 'postgres' : 'sqlserver';
}

/**
 * Builds the MDL script that imports the staged rows into the Mendix app:
 * connect to the staging database as `source`, select the staged columns,
 * and `import from` that query into the Mendix entity. mxcli assigns the
 * object ids and advances the sequence itself, so nothing here touches the
 * Mendix database directly.
 *
 * The query and the DSN are MDL string literals; identifiers inside the
 * query are quoted per the staging dialect, and the map's identifiers are
 * MDL identifiers (double-quoted), whatever the dialect.
 */
export function buildMxcliScript({
  staging,
  table,
  columns,
  mendixEntity,
}: MxcliScriptInput): string {
  if (columns.length === 0) {
    throw new Error('buildMxcliScript requires at least one column');
  }
  const dialect = staging.dialect;
  const query = `SELECT ${columns
    .map((column) => quoteIdent(dialect, column))
    .join(', ')} FROM ${quoteIdent(dialect, table)}`;
  const target = mendixEntity.split('.').map(mdlIdent).join('.');
  const map = columns
    .map((column) => `${mdlIdent(column)} as ${mdlIdent(column)}`)
    .join(', ');
  return [
    'mdl 1;',
    `sql connect ${driver(dialect)} ${mdlString(mxcliDsn(staging))} as source;`,
    `import from source query ${mdlString(query)} into ${target}`,
    `  map (${map})`,
    `  batch ${IMPORT_BATCH_SIZE};`,
  ].join('\n');
}

import { type Dialect, placeholder, quoteIdent } from './dialect';

/** One column of a single-row insert, with the value to parameterize. */
export interface InsertColumn {
  name: string;
  value: unknown;
}

/** SQL text plus the parameter values, in placeholder order. */
export interface InsertStatement {
  sql: string;
  params: unknown[];
}

/**
 * Normalises one value for the driver: SQL Server stores booleans as bit, so
 * `true`/`false` become `1`/`0` there; 64-bit Mendix ids are sent as strings
 * because they exceed the safe integer range; dates and nulls pass through.
 */
function toParam(dialect: Dialect, value: unknown): unknown {
  if (typeof value === 'boolean') {
    return dialect === 'sqlserver' ? (value ? 1 : 0) : value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  return value;
}

function placeholders(dialect: Dialect, start: number, count: number): string {
  return Array.from({ length: count }, (_, offset) => placeholder(dialect, start + offset)).join(
    ', ',
  );
}

function insertHead(dialect: Dialect, table: string, columns: string[]): string {
  const columnList = columns.map((column) => quoteIdent(dialect, column)).join(', ');
  return `INSERT INTO ${quoteIdent(dialect, table)} (${columnList}) VALUES `;
}

/** Builds a single-row INSERT with every value parameterized. */
export function insertSql(
  dialect: Dialect,
  table: string,
  columns: InsertColumn[],
): InsertStatement {
  if (columns.length === 0) {
    throw new Error('insertSql requires at least one column');
  }
  const params = columns.map((column) => toParam(dialect, column.value));
  const names = columns.map((column) => column.name);
  const sql = `${insertHead(dialect, table, names)}(${placeholders(dialect, 1, columns.length)})`;
  return { sql, params };
}

/** Builds a multi-row INSERT with every value parameterized. */
export function insertManySql(
  dialect: Dialect,
  table: string,
  columns: string[],
  rows: unknown[][],
): InsertStatement {
  if (columns.length === 0) {
    throw new Error('insertManySql requires at least one column');
  }
  if (rows.length === 0) {
    throw new Error('insertManySql requires at least one row');
  }
  const params: unknown[] = [];
  const tuples = rows.map((row, rowIndex) => {
    if (row.length !== columns.length) {
      throw new Error(`row ${rowIndex} has ${row.length} values, expected ${columns.length}`);
    }
    const tuple = `(${placeholders(dialect, params.length + 1, row.length)})`;
    params.push(...row.map((value) => toParam(dialect, value)));
    return tuple;
  });
  return { sql: `${insertHead(dialect, table, columns)}${tuples.join(', ')}`, params };
}

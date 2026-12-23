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
  /** Rows this statement inserts, when it is a multi-row INSERT. */
  rowCount?: number;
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

/** Row and parameter caps applied when splitting a multi-row insert. */
export interface InsertLimits {
  /** Maximum rows per statement; SQL Server allows 1000 in a VALUES clause. */
  maxRows?: number;
  /** Maximum parameters per statement; SQL Server allows 2100. */
  maxParams?: number;
}

/** SQL Server's VALUES-clause row cap. */
const DEFAULT_MAX_ROWS = 1000;
/** Well under SQL Server's 2100-parameter cap, and far under PostgreSQL's. */
const DEFAULT_MAX_PARAMS = 2000;

/**
 * Builds a multi-row INSERT with every value parameterized. One statement,
 * however many rows - use {@link insertManyStatements} for batches that may
 * exceed the database's limits.
 */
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
  return {
    sql: `${insertHead(dialect, table, columns)}${tuples.join(', ')}`,
    params,
    rowCount: rows.length,
  };
}

/**
 * Splits a multi-row insert into statements that each stay within the
 * database's limits: at most `maxRows` rows (default 1000, SQL Server's
 * VALUES cap) and `maxParams` parameters (default 2000, under SQL Server's
 * 2100 cap and far below PostgreSQL's 65535). Every statement is a complete
 * INSERT with its own parameter numbering starting at 1, and the statements
 * together cover the rows in order.
 */
export function insertManyStatements(
  dialect: Dialect,
  table: string,
  columns: string[],
  rows: unknown[][],
  limits: InsertLimits = {},
): InsertStatement[] {
  const maxRows = limits.maxRows ?? DEFAULT_MAX_ROWS;
  const maxParams = limits.maxParams ?? DEFAULT_MAX_PARAMS;
  if (!Number.isInteger(maxRows) || maxRows < 1) {
    throw new RangeError(`maxRows must be a positive integer, got ${maxRows}`);
  }
  if (!Number.isInteger(maxParams) || maxParams < 1) {
    throw new RangeError(`maxParams must be a positive integer, got ${maxParams}`);
  }
  if (columns.length === 0) {
    throw new Error('insertManyStatements requires at least one column');
  }
  if (rows.length === 0) {
    throw new Error('insertManyStatements requires at least one row');
  }
  if (columns.length > maxParams) {
    throw new Error(
      `a single row needs ${columns.length} parameters, above the limit of ${maxParams}`,
    );
  }
  const rowsPerStatement = Math.min(maxRows, Math.floor(maxParams / columns.length));
  const statements: InsertStatement[] = [];
  for (let start = 0; start < rows.length; start += rowsPerStatement) {
    statements.push(
      insertManySql(dialect, table, columns, rows.slice(start, start + rowsPerStatement)),
    );
  }
  return statements;
}

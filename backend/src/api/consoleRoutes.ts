import express, { type Response, type Router } from 'express';
import type { DbNotice, MendixDb } from '../db/MendixDb';
import { placeholder, quoteIdent } from '../sql/dialect';
import { connectedDb } from './connectionRoutes';
import type { SessionStore } from './sessionStore';

export interface ConsoleRouterOptions {
  sessions: SessionStore;
}

export class ConsoleRequestError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'ConsoleRequestError';
  }
}

interface ColumnRow {
  column_name: string;
  data_type: string;
  is_nullable: string | boolean;
}

interface PrimaryKeyRow {
  column_name: string;
}

/** One physical column of a Mendix entity's table. */
export interface ConsoleColumn {
  name: string;
  dataType: string;
  nullable: boolean;
  primaryKey: boolean;
}

/** Metadata of the table the Data Browser shows. */
export interface ConsoleTable {
  entity: string;
  table: string;
  columns: ConsoleColumn[];
  primaryKeys: string[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readEntity(body: unknown): string {
  const record = asRecord(body);
  const entity = record?.entity;
  if (typeof entity !== 'string' || entity === '') {
    throw new ConsoleRequestError('entity is required');
  }
  return entity;
}

function textCast(db: MendixDb): string {
  return db.dialect === 'postgres' ? 'TEXT' : 'NVARCHAR(MAX)';
}

/**
 * Prefixes non-ASCII string literals with `N` for SQL Server: a plain
 * `'สมชาย'` literal is read through the database code page and matches
 * nothing, while `N'สมชาย'` compares as Unicode (1101 rows vs 0 in practice).
 * Comments, bracketed/double-quoted identifiers and already-prefixed
 * literals are left untouched.
 */
export function unicodeStringLiterals(sql: string): string {
  let result = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      if (end === -1) {
        result += sql.slice(i);
        break;
      }
      result += sql.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) {
        result += sql.slice(i);
        break;
      }
      result += sql.slice(i, end + 2);
      i = end + 2;
      continue;
    }
    if (ch === '[' || ch === '"') {
      const closer = ch === '[' ? ']' : '"';
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === closer) {
          if (sql[j + 1] === closer) {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      result += sql.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      let closed = false;
      while (j < sql.length) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      const literal = sql.slice(i, j);
      const content = closed ? literal.slice(1, -1) : literal.slice(1);
      const alreadyUnicode =
        i > 0 &&
        (sql[i - 1] === 'N' || sql[i - 1] === 'n') &&
        (i < 2 || !/[\w$]/.test(sql[i - 2]!));
      result +=
        !alreadyUnicode && /[^\x00-\x7F]/.test(content) ? `N${literal}` : literal;
      i = j;
      continue;
    }
    result += ch;
    i += 1;
  }
  return result;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** One database notice as psql prints it (severity, message, detail, hint). */
export function formatNotice(notice: DbNotice): string {
  const severity = notice.severity ?? 'NOTICE';
  const lines = [`${severity}:  ${notice.message ?? ''}`];
  if (notice.detail !== undefined && notice.detail !== '') {
    lines.push(`DETAIL:  ${notice.detail}`);
  }
  if (notice.hint !== undefined && notice.hint !== '') {
    lines.push(`HINT:  ${notice.hint}`);
  }
  if (notice.where !== undefined && notice.where !== '') {
    lines.push(`CONTEXT:  ${notice.where}`);
  }
  return lines.join('\n');
}

/**
 * Reads one Mendix table's physical columns and primary key from the
 * database's own metadata. Names from the request are only used to look the
 * entity up as a parameter; SQL identifiers are always quoted from metadata.
 */
export async function readConsoleTable(db: MendixDb, entity: string): Promise<ConsoleTable> {
  const p = (index: number) => placeholder(db.dialect, index);
  const entityRows = await db.query<{ table_name: string }>(
    `SELECT table_name FROM mendixsystem$entity WHERE entity_name = ${p(1)}`,
    [entity],
  );
  const table = entityRows[0]?.table_name;
  if (table === undefined) {
    throw new ConsoleRequestError(`Unknown entity "${entity}"`, 404);
  }

  const columnsSql =
    db.dialect === 'postgres'
      ? `SELECT column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_name = ${p(1)} AND table_schema = current_schema()
ORDER BY ordinal_position`
      : `SELECT column_name, data_type, is_nullable
FROM INFORMATION_SCHEMA.COLUMNS
WHERE TABLE_NAME = ${p(1)}
ORDER BY ORDINAL_POSITION`;
  const columnRows = await db.query<ColumnRow>(columnsSql, [table]);
  if (columnRows.length === 0) {
    throw new ConsoleRequestError(`Table "${table}" has no readable columns`, 404);
  }

  const pkSql =
    db.dialect === 'postgres'
      ? `SELECT kcu.column_name
FROM information_schema.table_constraints tc
JOIN information_schema.key_column_usage kcu
  ON tc.constraint_name = kcu.constraint_name
 AND tc.table_schema = kcu.table_schema
 AND tc.table_name = kcu.table_name
WHERE tc.constraint_type = 'PRIMARY KEY'
  AND tc.table_name = ${p(1)}
  AND tc.table_schema = current_schema()
ORDER BY kcu.ordinal_position`
      : `SELECT kcu.COLUMN_NAME AS column_name
FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
  ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
 AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA
 AND tc.TABLE_NAME = kcu.TABLE_NAME
WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
  AND tc.TABLE_NAME = ${p(1)}
ORDER BY kcu.ORDINAL_POSITION`;
  const pkRows = await db.query<PrimaryKeyRow>(pkSql, [table]);
  const primaryKeys = pkRows.map((row) => row.column_name);

  return {
    entity,
    table,
    primaryKeys,
    columns: columnRows.map((row) => ({
      name: row.column_name,
      dataType: row.data_type,
      nullable: row.is_nullable === 'YES' || row.is_nullable === true,
      primaryKey: primaryKeys.some(
        (key) => key.toLowerCase() === row.column_name.toLowerCase(),
      ),
    })),
  };
}

function columnOf(table: ConsoleTable, name: string): ConsoleColumn | undefined {
  return table.columns.find((column) => column.name.toLowerCase() === name.toLowerCase());
}

/** A display/edit value converted to the type the column expects. */
function coerceValue(column: ConsoleColumn, raw: string | null): unknown {
  if (raw === null || raw === '') return null;
  const type = column.dataType.toLowerCase();
  if (type === 'bit' || type === 'boolean' || type === 'bool') {
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
    throw new ConsoleRequestError(`Column "${column.name}" expects true or false, got "${raw}"`);
  }
  return raw;
}

function cellText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return value.toString('hex');
  return String(value);
}

function readKey(
  table: ConsoleTable,
  body: Record<string, unknown>,
): { columns: ConsoleColumn[]; params: unknown[] } {
  const key = asRecord(body.key);
  if (key === undefined) throw new ConsoleRequestError('key is required');
  const columns: ConsoleColumn[] = [];
  const params: unknown[] = [];
  if (table.primaryKeys.length > 0) {
    for (const pkName of table.primaryKeys) {
      const column = columnOf(table, pkName);
      if (column === undefined) continue;
      const raw = key[column.name] ?? key[pkName];
      if (typeof raw !== 'string') {
        throw new ConsoleRequestError(`key.${column.name} must be a string`);
      }
      columns.push(column);
      params.push(coerceValue(column, raw));
    }
    return { columns, params };
  }
  // No primary key: identify the row by all provided column values
  // (whole-row match; NULL values become IS NULL in the WHERE clause).
  for (const [name, raw] of Object.entries(key)) {
    const column = columnOf(table, name);
    if (column === undefined) {
      throw new ConsoleRequestError(`Unknown column "${name}" on table "${table.table}"`);
    }
    if (typeof raw !== 'string' && raw !== null) {
      throw new ConsoleRequestError(`key.${name} must be a string or null`);
    }
    columns.push(column);
    params.push(raw === null ? null : coerceValue(column, raw));
  }
  if (columns.length === 0) {
    throw new ConsoleRequestError('key must contain at least one column');
  }
  return { columns, params };
}

/** WHERE fragments for a row key, appending non-NULL values to `params`. */
function buildKeyWhere(
  db: MendixDb,
  key: { columns: ConsoleColumn[]; params: unknown[] },
  params: unknown[],
): string[] {
  return key.columns.map((column, index) => {
    const value = key.params[index];
    if (value === null || value === undefined) {
      return `${quoteIdent(db.dialect, column.name)} IS NULL`;
    }
    params.push(value);
    return `${quoteIdent(db.dialect, column.name)} = ${placeholder(db.dialect, params.length)}`;
  });
}

/** Maps physical columns to their metadata, rejecting names that do not exist. */
function readValues(
  table: ConsoleTable,
  value: unknown,
  rejectPrimaryKeys: boolean,
): { columns: ConsoleColumn[]; raw: string[] } {
  const record = asRecord(value);
  if (record === undefined) throw new ConsoleRequestError('values must be an object');
  const columns: ConsoleColumn[] = [];
  const raw: string[] = [];
  for (const [name, entry] of Object.entries(record)) {
    const column = columnOf(table, name);
    if (column === undefined) {
      throw new ConsoleRequestError(`Unknown column "${name}" on table "${table.table}"`);
    }
    if (rejectPrimaryKeys && column.primaryKey) continue;
    if (typeof entry !== 'string' && entry !== null) {
      throw new ConsoleRequestError(`values.${name} must be a string or null`);
    }
    columns.push(column);
    raw.push(entry ?? '');
  }
  return { columns, raw };
}

/** The UPDATE statement for one row's changed cells, parameters in order. */
function buildUpdateSql(
  db: MendixDb,
  table: ConsoleTable,
  key: { columns: ConsoleColumn[]; params: unknown[] },
  values: { columns: ConsoleColumn[]; raw: string[] },
): { sql: string; params: unknown[] } {
  const sets = values.columns.map(
    (column, index) =>
      `${quoteIdent(db.dialect, column.name)} = ${placeholder(db.dialect, index + 1)}`,
  );
  const params: unknown[] = values.raw.map((raw, index) =>
    coerceValue(values.columns[index]!, raw),
  );
  const whereClauses = buildKeyWhere(db, key, params);
  return {
    sql: `UPDATE ${quoteIdent(db.dialect, table.table)} SET ${sets.join(', ')} WHERE ${whereClauses.join(' AND ')}`,
    params,
  };
}

function respondConsoleError(res: Response, error: unknown, fallback: string): void {
  if (error instanceof ConsoleRequestError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  const message = error instanceof Error ? error.message : fallback;
  res.status(502).json({ error: message.slice(0, 500) || fallback });
}

function readCount(value: unknown, fallback: number, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return fallback;
  return Math.min(Math.max(value, minimum), maximum);
}

/**
 * Caps a SELECT at `limit` rows in the database itself (instead of fetching
 * every row and slicing in Node). Queries that already carry TOP/LIMIT are
 * left untouched; ORDER BY is preserved by injecting TOP right after
 * SELECT [DISTINCT] on SQL Server / appending LIMIT on PostgreSQL.
 */
export function capSelectRows(
  sql: string,
  dialect: 'postgres' | 'sqlserver',
  limit = 1000,
): string {
  const trimmed = sql.trim();
  if (dialect === 'sqlserver') {
    if (/\bTOP\s*\(?\s*\d/i.test(trimmed)) return sql;
    const match = /^((?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*SELECT\s+(?:DISTINCT\s+)?)/i.exec(
      trimmed,
    );
    if (match === null) return sql;
    const head = match[1]!;
    return trimmed.slice(0, head.length) + `TOP (${limit}) ` + trimmed.slice(head.length);
  }
  if (/\bLIMIT\s+\d/i.test(trimmed) || /\bFETCH\s+(FIRST|NEXT)\b/i.test(trimmed)) {
    return sql;
  }
  return `${trimmed.replace(/;\s*$/, '')} LIMIT ${limit}`;
}

/**
 * Rewrites a SELECT into one `limit`-sized page at `offset`, so a result
 * larger than the page can be fetched lazily in chunks (the first page at
 * run time, later pages as the grid scrolls) while the response still
 * reports the true total. A user TOP/LIMIT caps the total (and the page
 * shrinks near it); ORDER BY is preserved (OFFSET/FETCH goes after it on
 * SQL Server, LIMIT/OFFSET at the end on PostgreSQL). Returns null for
 * shapes that cannot be rewritten safely (TOP PERCENT/WITH TIES, an
 * existing OFFSET/FETCH), where the caller falls back to capSelectRows.
 */
export function pageSelectRows(
  sql: string,
  dialect: 'postgres' | 'sqlserver',
  offset: number,
  limit: number,
): { sql: string; limit: number } | null {
  const trimmed = sql.trim().replace(/;\s*$/, '');
  if (dialect === 'sqlserver') {
    if (
      /\bTOP\s*\(?\s*\d+\s*\)?\s+PERCENT\b/i.test(trimmed) ||
      /\bWITH\s+TIES\b/i.test(trimmed) ||
      /\bOFFSET\s+\d+\s+ROWS?\b/i.test(trimmed)
    ) {
      return null;
    }
    let cap: number | null = null;
    let core = trimmed;
    const top = /\bTOP\s*\(?\s*(\d+)\s*\)?/i.exec(core);
    if (top !== null) {
      cap = Number.parseInt(top[1]!, 10);
      core = core.replace(/\bTOP\s*\(?\s*\d+\s*\)?\s*/i, '');
    }
    const effective = cap === null ? limit : Math.max(0, Math.min(limit, cap - offset));
    const orderBy = /\bORDER\s+BY\b/i.test(core) ? '' : ' ORDER BY (SELECT NULL)';
    return {
      sql: `${core}${orderBy} OFFSET ${offset} ROWS FETCH NEXT ${effective} ROWS ONLY`,
      limit: effective,
    };
  }
  if (/\bFETCH\s+(FIRST|NEXT)\b/i.test(trimmed) || /\bOFFSET\s+\d+/i.test(trimmed)) {
    return null;
  }
  let cap: number | null = null;
  let core = trimmed;
  const limitMatch = /\bLIMIT\s+(\d+|ALL)\b/i.exec(core);
  if (limitMatch !== null) {
    if (limitMatch[1]!.toUpperCase() !== 'ALL') cap = Number.parseInt(limitMatch[1]!, 10);
    core = core.replace(/\bLIMIT\s+(?:\d+|ALL)\b/i, '');
  }
  const effective = cap === null ? limit : Math.max(0, Math.min(limit, cap - offset));
  return { sql: `${core.trimEnd()} LIMIT ${effective} OFFSET ${offset}`, limit: effective };
}

/**
 * Wraps a SELECT to count its true row total (a user TOP/LIMIT still caps
 * it). On SQL Server a trailing ORDER BY is dropped first: ORDER BY is
 * not allowed inside a derived table (without TOP/OFFSET), and ordering
 * does not affect a count. An ORDER BY inside a subquery is left alone —
 * detected by the tail after it closing a parenthesis.
 */
export function countSelectRows(
  sql: string,
  dialect: 'postgres' | 'sqlserver' = 'sqlserver',
): string {
  let trimmed = sql.trim().replace(/;\s*$/, '');
  if (dialect === 'sqlserver') {
    const matches = [...trimmed.matchAll(/\bORDER\s+BY\b/gi)];
    const last = matches.at(-1);
    if (last !== undefined && last.index !== undefined) {
      const tail = trimmed.slice(last.index);
      let depth = 0;
      let trailing = true;
      for (const ch of tail) {
        if (ch === '(') depth += 1;
        else if (ch === ')') {
          depth -= 1;
          if (depth < 0) trailing = false;
        }
      }
      if (trailing && depth === 0) trimmed = trimmed.slice(0, last.index).trimEnd();
    }
  }
  return `SELECT COUNT(*) AS __total FROM (${trimmed}) AS __count_sub`;
}

/**
 * Data Browser + SQL Console endpoints on the existing session connection.
 *
 * Every table/column name used in generated SQL comes from the database's
 * metadata and is quoted; values travel as parameters. Only the SQL Console
 * runs user-supplied SQL; non-read-only SQL runs in one transaction.
 */
export function createConsoleRouter({ sessions }: ConsoleRouterOptions): Router {
  const router = express.Router();

  router.post('/console/table', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) return;
    try {
      const entity = readEntity(req.body);
      res.json(await readConsoleTable(db, entity));
    } catch (error) {
      respondConsoleError(res, error, 'Could not read from the database');
    }
  });

  router.post('/console/rows', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) return;
    try {
      const body = asRecord(req.body);
      if (body === undefined) throw new ConsoleRequestError('body must be a JSON object');
      const entity = readEntity(body);
      const table = await readConsoleTable(db, entity);
      const page = readCount(body.page, 1, 1, 1_000_000);
      const pageSize = readCount(body.pageSize, 25, 1, 200);
      const sortName = typeof body.sort === 'string' ? body.sort : '';
      const sortColumn =
        columnOf(table, sortName) ??
        columnOf(table, table.primaryKeys[0] ?? '') ??
        table.columns[0]!;
      const direction = body.dir === 'desc' ? 'DESC' : 'ASC';

      const tableSql = quoteIdent(db.dialect, table.table);
      const cast = textCast(db);
      const search = typeof body.search === 'string' ? body.search.trim() : '';
      let whereSql = '';
      const params: unknown[] = [];
      if (search !== '') {
        const p = placeholder(db.dialect, 1);
        whereSql = ` WHERE (${table.columns
          .map((column) => `CAST(${quoteIdent(db.dialect, column.name)} AS ${cast}) LIKE ${p} ESCAPE '\\'`)
          .join(' OR ')})`;
        params.push(`%${escapeLike(search)}%`);
      }

      const countRows = await db.query<{ total: unknown }>(
        `SELECT COUNT(*) AS total FROM ${tableSql}${whereSql}`,
        params,
      );
      const total = Number(countRows[0]?.total ?? 0);
      const offset = (page - 1) * pageSize;
      const selectList = table.columns
        .map(
          (column) =>
            `CAST(${quoteIdent(db.dialect, column.name)} AS ${cast}) AS ${quoteIdent(db.dialect, column.name)}`,
        )
        .join(', ');
      const orderBy = ` ORDER BY ${quoteIdent(db.dialect, sortColumn.name)} ${direction}`;
      const pageSql =
        db.dialect === 'postgres'
          ? `SELECT ${selectList} FROM ${tableSql}${whereSql}${orderBy} LIMIT ${pageSize} OFFSET ${offset}`
          : `SELECT ${selectList} FROM ${tableSql}${whereSql}${orderBy} OFFSET ${offset} ROWS FETCH NEXT ${pageSize} ROWS ONLY`;
      const rawRows = await db.query<Record<string, unknown>>(pageSql, params);
      const columnNames = table.columns.map((column) => column.name);
      const rows = rawRows.map((row) => {
        const lower = new Map(Object.entries(row).map(([key, value]) => [key.toLowerCase(), value]));
        return Object.fromEntries(
          columnNames.map((name) => [name, cellText(lower.get(name.toLowerCase()))]),
        );
      });

      res.json({ ...table, page, pageSize, total, rows });
    } catch (error) {
      respondConsoleError(res, error, 'Could not read from the database');
    }
  });

  router.post('/console/row/update', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) return;
    try {
      const body = asRecord(req.body);
      if (body === undefined) throw new ConsoleRequestError('body must be a JSON object');
      const table = await readConsoleTable(db, readEntity(body));
      const key = readKey(table, body);
      const values = readValues(table, body.changes, true);
      if (values.columns.length === 0) {
        throw new ConsoleRequestError('No editable columns were changed');
      }
      const statement = buildUpdateSql(db, table, key, values);
      const updated = await db.execute(statement.sql, statement.params);
      res.json({ updated });
    } catch (error) {
      respondConsoleError(res, error, 'Could not write to the database');
    }
  });

  /** Commits many staged cell edits (possibly across rows) in one transaction. */
  router.post('/console/commit', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) return;
    try {
      const body = asRecord(req.body);
      if (body === undefined) throw new ConsoleRequestError('body must be a JSON object');
      const entity = readEntity(body);
      const rawUpdates = body.updates;
      if (!Array.isArray(rawUpdates) || rawUpdates.length === 0) {
        throw new ConsoleRequestError('updates must contain at least one row change');
      }
      if (rawUpdates.length > 1000) {
        throw new ConsoleRequestError('updates may contain at most 1000 rows');
      }
      const result = await db.transaction(async (tx) => {
        const table = await readConsoleTable(tx, entity);
        let updated = 0;
        let cells = 0;
        for (const entry of rawUpdates) {
          const update = asRecord(entry);
          if (update === undefined) {
            throw new ConsoleRequestError('each update must be an object');
          }
          const key = readKey(table, update);
          const values = readValues(table, update.changes, true);
          if (values.columns.length === 0) continue;
          const statement = buildUpdateSql(tx, table, key, values);
          updated += await tx.execute(statement.sql, statement.params);
          cells += values.columns.length;
        }
        return { updated, cells };
      });
      res.json(result);
    } catch (error) {
      respondConsoleError(res, error, 'Could not write to the database');
    }
  });

  router.post('/console/row/insert', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) return;
    try {
      const body = asRecord(req.body);
      if (body === undefined) throw new ConsoleRequestError('body must be a JSON object');
      const table = await readConsoleTable(db, readEntity(body));
      const values = readValues(table, body.values, false);
      const provided = values.columns
        .map((column, index) => ({ column, raw: values.raw[index]! }))
        .filter((entry) => entry.raw !== '');
      if (provided.length === 0) {
        throw new ConsoleRequestError('Provide at least one column value to insert');
      }
      const params = provided.map((entry) => coerceValue(entry.column, entry.raw));
      const sql = `INSERT INTO ${quoteIdent(db.dialect, table.table)} (${provided
        .map((entry) => quoteIdent(db.dialect, entry.column.name))
        .join(', ')}) VALUES (${provided
        .map((_entry, index) => placeholder(db.dialect, index + 1))
        .join(', ')})`;
      const inserted = await db.execute(sql, params);
      res.json({ inserted });
    } catch (error) {
      respondConsoleError(res, error, 'Could not write to the database');
    }
  });

  router.post('/console/row/delete', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) return;
    try {
      const body = asRecord(req.body);
      if (body === undefined) throw new ConsoleRequestError('body must be a JSON object');
      const table = await readConsoleTable(db, readEntity(body));
      const key = readKey(table, body);
      const deleteParams: unknown[] = [];
      const clauses = buildKeyWhere(db, key, deleteParams);
      const sql = `DELETE FROM ${quoteIdent(db.dialect, table.table)} WHERE ${clauses.join(' AND ')}`;
      const deleted = await db.execute(sql, deleteParams);
      res.json({ deleted });
    } catch (error) {
      respondConsoleError(res, error, 'Could not write to the database');
    }
  });

  router.post('/console/query', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) return;
    try {
      const body = asRecord(req.body);
      if (body === undefined) throw new ConsoleRequestError('body must be a JSON object');
      const typedSql = typeof body.sql === 'string' ? body.sql.trim() : '';
      if (typedSql === '') throw new ConsoleRequestError('sql is required');
      // SQL Server reads plain literals through the database code page, which
      // mangles Thai text; N-prefixed literals compare as Unicode.
      const sql =
        db.dialect === 'sqlserver' ? unicodeStringLiterals(typedSql) : typedSql;

      const withoutComments = sql
        .replace(/^\s*(--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/g, '')
        .trim();
      const firstWord = /^([A-Za-z]+)/.exec(withoutComments)?.[1]?.toUpperCase() ?? '';
      const looksWrite =
        /\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CREATE|ALTER|DROP|EXEC|EXECUTE|CALL|GRANT|REVOKE)\b/i.test(
          withoutComments,
        );
      const readOnly =
        ['SELECT', 'SHOW', 'EXPLAIN', 'DESCRIBE', 'DESC', 'VALUES'].includes(firstWord) && !looksWrite;

      const startedAt = Date.now();
      // PostgreSQL notices (DO block RAISE NOTICE, warnings, ...) travel
      // back with the response so the SQL Console can show them like psql.
      const notices: string[] = []
      const options = {
        onNotice: (notice: DbNotice) => {
          notices.push(formatNotice(notice));
        },
      };
      if (readOnly) {
        // Results come back in 1000-row pages: the first page runs with the
        // query, later pages ({offset}) load as the grid scrolls to the
        // bottom. rowCount on the first page is the true total (counted in
        // the database), so the grid can show "Showing X of N rows" for the
        // real N even when N > 1000.
        const limit = 1000;
        const offset = readCount(body.offset, 0, 0, 1_000_000);
        const page =
          firstWord === 'SELECT' ? pageSelectRows(sql, db.dialect, offset, limit) : null;

        if (page === null && offset > 0) {
          // This SQL shape cannot be paged; there is nothing beyond page 1.
          res.json({
            kind: 'select',
            columns: [],
            rows: [],
            rowCount: offset,
            truncated: false,
            durationMs: Date.now() - startedAt,
          });
          return;
        }

        let rawRows: Record<string, unknown>[];
        let rowCount: number;
        let truncated = false;
        if (page !== null) {
          rawRows = await db.query<Record<string, unknown>>(page.sql, undefined, options);
          if (offset === 0) {
            if (rawRows.length >= page.limit && page.limit >= limit) {
              // A full page came back: count the true total in the database.
              try {
                const counted = await db.query<Record<string, unknown>>(
                  countSelectRows(sql, db.dialect),
                );
                const total = Number(Object.values(counted[0] ?? {})[0]);
                if (Number.isFinite(total)) {
                  rowCount = total;
                  truncated = total > rawRows.length;
                } else {
                  rowCount = rawRows.length;
                  truncated = true;
                }
              } catch {
                rowCount = rawRows.length;
                truncated = true;
              }
            } else {
              rowCount = rawRows.length;
            }
          } else {
            rowCount = offset + rawRows.length;
            truncated = page.limit > 0 && rawRows.length >= page.limit;
          }
        } else {
          const cappedSql = capSelectRows(sql, db.dialect, limit);
          const fetched = await db.query<Record<string, unknown>>(cappedSql, undefined, options);
          rawRows = fetched.slice(0, limit);
          rowCount = fetched.length;
          truncated =
            cappedSql !== sql ? fetched.length >= limit : fetched.length > limit;
        }
        const columns = rawRows.length > 0 ? Object.keys(rawRows[0]!) : [];
        res.json({
          kind: 'select',
          columns,
          rows: rawRows.map((row) => columns.map((column) => cellText(row[column]))),
          rowCount,
          truncated,
          durationMs: Date.now() - startedAt,
          ...(notices.length > 0 ? { notices } : {}),
        });
        return;
      }

      const affected = await db.transaction(async (tx) =>
        tx.execute(sql, undefined, options),
      );
      res.json({
        kind: 'write',
        affected,
        durationMs: Date.now() - startedAt,
        ...(notices.length > 0 ? { notices } : {}),
      });
    } catch (error) {
      respondConsoleError(res, error, 'Could not run the query');
    }
  });

  return router;
}

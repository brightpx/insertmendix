import type { MendixDb } from '../db/MendixDb';
import {
  directInsert,
  InsertRequestError,
  type DirectInsertOptions,
  type InsertResult,
  type RowValues,
} from '../insert/directInsert';
import { entityDetail, listEntities } from '../metadata/metadata';
import {
  parseInsertExpressions,
  splitStatements,
  type Token,
  type ValueCell,
  type ValueToken,
} from '../patch/sqlPatcher';
import { placeholder, quoteIdent } from '../sql/dialect';

/**
 * Bulk import from an uploaded `.sql` file of INSERT statements.
 *
 * The user picks the target entity (the dropdown's table); INSERTs for other
 * tables and non-INSERT statements are skipped and counted. The `id` column -
 * missing, or carrying ids from a previous system - is dropped, as are the
 * columns Mendix maintains itself (created/changed dates, owner, version):
 * the direct insert path generates fresh Mendix ids and managed values, in
 * one transaction, which is the fastest path this app has.
 *
 * Only plain `INSERT INTO <table> (<columns>) VALUES (<literals>)` statements
 * are read (the same shape the SQL patcher parses). An INSERT into the target
 * table in any other shape is an error rather than a silent skip, so a file
 * cannot lose rows unnoticed.
 */

/** What a bulk preview found in the file, without writing anything. */
export interface BulkPreview {
  entity: string;
  table: string;
  rowCount: number;
  /** Attribute/association names the file's columns mapped to, in file order. */
  mappedColumns: string[];
  /** Columns dropped because the insert regenerates them (id and managed columns). */
  ignoredColumns: string[];
  /** Statements skipped: other tables' INSERTs and non-INSERT statements. */
  skippedStatements: number;
  /** The first rows as they would be inserted (new ids are not assigned yet). */
  sampleRows: RowValues[];
}

/** Rows returned in one preview page; Import still inserts every row. */
export const PREVIEW_SAMPLE_ROWS = 50;

/** What was planned: the rows to insert plus the preview they came from. */
interface BulkPlan {
  rows: RowValues[];
  preview: BulkPreview;
}

/**
 * Columns Mendix maintains itself, by lowercase name. The same candidates the
 * direct insert fills (created/changed dates, owner, changed-by, version),
 * plus the `system$` spellings, so a dump's values never override them.
 */
const MANAGED_COLUMNS = new Set([
  'id',
  'createddate',
  'created_date',
  'changeddate',
  'changed_date',
  'system$owner',
  'system$changedby',
  'owner',
  'owner_id',
  'changedby',
  'changed_by_id',
  'changed_by',
  'mxobjectversion',
]);

/** One value literal as the rows editor's text: the direct insert converts types. */
function valueText(token: ValueToken): string {
  if (token.kind === 'string') return String(token.value);
  if (token.kind === 'number') return String(token.value);
  if (token.kind === 'opaque') return token.text;
  const word = String(token.value).toUpperCase();
  if (word === 'NULL') return '';
  if (word === 'TRUE') return 'true';
  if (word === 'FALSE') return 'false';
  return token.text;
}

/** A literal or empty cell as text, or undefined when the cell is an expression. */
function cellLiteral(cell: ValueCell): string | undefined {
  if (cell.tokens.length === 0) return '';
  if (cell.tokens.length !== 1) return undefined;
  const token = cell.tokens[0]!;
  if (token.kind === 'string' || token.kind === 'number' || token.kind === 'opaque') {
    return valueText(token as ValueToken);
  }
  if (token.kind === 'word') {
    const word = String(token.value).toUpperCase();
    if (word === 'NULL') return '';
    if (word === 'TRUE') return 'true';
    if (word === 'FALSE') return 'false';
  }
  return undefined;
}

interface PendingExpression {
  row: RowValues;
  key: string;
  expression: string;
}

/**
 * Evaluates SQL expressions used in VALUES (for example RIGHT(REPLICATE(...))
 * or a scalar subquery) against the connected database, read-only, and fills
 * the waiting row cells with their string result. Chunked so one SELECT does
 * not grow past the database's column limit.
 */
async function evaluateBulkExpressions(
  db: MendixDb,
  pending: PendingExpression[],
): Promise<void> {
  const CHUNK = 40;
  const castType = db.dialect === 'postgres' ? 'TEXT' : 'NVARCHAR(MAX)';
  for (let start = 0; start < pending.length; start += CHUNK) {
    const chunk = pending.slice(start, start + CHUNK);
    const columns = chunk
      .map((item, index) => `CAST((${item.expression}) AS ${castType}) AS c${index}`)
      .join(', ');
    let result: Record<string, unknown>[];
    try {
      result = await db.query<Record<string, unknown>>(`SELECT ${columns}`);
    } catch {
      throw new InsertRequestError(
        'Could not evaluate a SQL expression in the file; Bulk import can evaluate read-only expressions without variables. Use Patch SQL file for scripts with DECLARE/variables.',
      );
    }
    const values = result[0];
    if (values === undefined) {
      throw new InsertRequestError('Could not evaluate a SQL expression in the file');
    }
    chunk.forEach((item, index) => {
      const value = values[`c${index}`];
      item.row[item.key] = value === null || value === undefined ? '' : String(value);
    });
  }
}

function wordIs(token: Token | undefined, word: string): boolean {
  return token !== undefined && token.kind === 'word' && String(token.value).toUpperCase() === word;
}

/**
 * The last part of the table an INSERT names, or undefined when the statement
 * is not an INSERT at all. Used only to tell a target-table INSERT we cannot
 * read (an error) from a statement we skip.
 */
function insertTableName(tokens: Token[]): string | undefined {
  let index = 0;
  if (!wordIs(tokens[index], 'INSERT')) return undefined;
  index += 1;
  if (!wordIs(tokens[index], 'INTO')) return undefined;
  index += 1;
  let table: string | undefined;
  for (;;) {
    const token = tokens[index];
    if (token === undefined || (token.kind !== 'word' && token.kind !== 'quoted')) return undefined;
    table = String(token.value);
    index += 1;
    if (tokens[index]?.kind === 'punct' && tokens[index]?.value === '.') {
      index += 1;
      continue;
    }
    break;
  }
  return table;
}

/** Reads the selected entity's table, or fails as a request error. */
async function readTargetTable(db: MendixDb, entity: string): Promise<string> {
  const rows = await db.query<{ table_name: string }>(
    `SELECT table_name FROM mendixsystem$entity WHERE entity_name = ${placeholder(db.dialect, 1)}`,
    [entity],
  );
  const table = rows[0]?.table_name;
  if (table === undefined) {
    throw new InsertRequestError(`Unknown entity "${entity}"`, 404);
  }
  return table;
}

/** Parses the file and maps its target-table rows to attribute values. Never writes. */
async function planBulkImport(db: MendixDb, entity: string, sql: string): Promise<BulkPlan> {
  const table = await readTargetTable(db, entity);
  const detail = await entityDetail(db, entity);

  // Physical column name -> attribute name, and attribute name -> itself, so a
  // file written with either spelling maps. Association FK columns map to the
  // association, which only the direct path can write.
  const keyByColumn = new Map<string, string>();
  for (const attribute of detail.attributes) {
    keyByColumn.set(attribute.column.toLowerCase(), attribute.name);
    keyByColumn.set(attribute.name.toLowerCase(), attribute.name);
  }
  for (const association of detail.associations) {
    if (association.column !== '') {
      keyByColumn.set(association.column.toLowerCase(), association.name);
    }
  }

  const rows: RowValues[] = [];
  const mappedColumns: string[] = [];
  const mappedSeen = new Set<string>();
  const ignoredColumns: string[] = [];
  const ignoredSeen = new Set<string>();
  const unknownColumns: string[] = [];
  const fileTables: string[] = [];
  const rememberTable = (name: string) => {
    if (!fileTables.some((seen) => seen.toLowerCase() === name.toLowerCase())) {
      fileTables.push(name);
    }
  };
  let skippedStatements = 0;
  const pendingExpressions: PendingExpression[] = [];

  for (const statement of splitStatements(sql)) {
    const parsed = parseInsertExpressions(statement.tokens, {
      allowEmptyCells: true,
      allowTrailingComma: true,
    });
    if (parsed === null) {
      const named = insertTableName(statement.tokens);
      if (named !== undefined) rememberTable(named);
      if (named !== undefined && named.toLowerCase() === table.toLowerCase()) {
        throw new InsertRequestError(
          `An INSERT into "${table}" could not be read: expected INSERT INTO <table> (<columns>) VALUES (...). For SQL scripts, use Patch SQL file.`,
        );
      }
      skippedStatements += 1;
      continue;
    }
    rememberTable(parsed.table);
    if (parsed.table.toLowerCase() !== table.toLowerCase()) {
      skippedStatements += 1;
      continue;
    }

    const keys = parsed.columns.map((column) => {
      const lower = column.name.toLowerCase();
      if (MANAGED_COLUMNS.has(lower)) {
        if (!ignoredSeen.has(lower)) {
          ignoredSeen.add(lower);
          ignoredColumns.push(column.name);
        }
        return null;
      }
      const key = keyByColumn.get(lower);
      if (key === undefined) {
        unknownColumns.push(column.name);
        return null;
      }
      if (!mappedSeen.has(key)) {
        mappedSeen.add(key);
        mappedColumns.push(key);
      }
      return key;
    });

    for (const cells of parsed.rows) {
      const row: RowValues = {};
      cells.forEach((cell, columnIndex) => {
        const key = keys[columnIndex];
        if (key === null || key === undefined) return;
        const literal = cellLiteral(cell);
        if (literal !== undefined) {
          row[key] = literal;
          return;
        }
        // An empty cell is NULL/not set; any other multi-token cell is a SQL
        // expression, evaluated read-only against the database after parsing.
        row[key] = '';
        pendingExpressions.push({
          row,
          key,
          expression: sql.slice(cell.start, cell.end),
        });
      });
      rows.push(row);
    }
  }

  if (unknownColumns.length > 0) {
    throw new InsertRequestError(
      `Unknown columns for entity "${entity}": ${[...new Set(unknownColumns)].join(', ')}`,
    );
  }
  if (pendingExpressions.length > 0) {
    await evaluateBulkExpressions(db, pendingExpressions);
  }
  if (rows.length === 0) {
    let message = `No INSERT rows for table "${table}" were found in the SQL file.`;
    if (fileTables.length > 0) {
      let entities: Awaited<ReturnType<typeof listEntities>> = [];
      try {
        entities = await listEntities(db);
      } catch {
        // The suggestion is best-effort; keep the plain table names.
      }
      const described = fileTables.map((name) => {
        const match = entities.find(
          (candidate) => candidate.tableName.toLowerCase() === name.toLowerCase(),
        );
        return match === undefined ? name : `${name} (${match.entityName})`;
      });
      message += ` The file inserts into: ${described.join(', ')} - select that entity in the sidebar and upload again.`;
    }
    throw new InsertRequestError(message);
  }

  return {
    rows,
    preview: {
      entity,
      table,
      rowCount: rows.length,
      mappedColumns,
      ignoredColumns,
      skippedStatements,
      sampleRows: rows,
    },
  };
}

/** One page of the preview table; the whole file is still parsed for it. */
export interface BulkPreviewOptions {
  /** 0-based row index the page starts at. */
  offset?: number;
  /** Rows per page (default {@link PREVIEW_SAMPLE_ROWS}). */
  limit?: number;
}

/** Reads the file's INSERTs for the selected entity; never writes. */
export async function previewBulkImport(
  db: MendixDb,
  entity: string,
  sql: string,
  options: BulkPreviewOptions = {},
): Promise<BulkPreview> {
  const { preview } = await planBulkImport(db, entity, sql);
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? PREVIEW_SAMPLE_ROWS)), 1000);
  return { ...preview, sampleRows: preview.sampleRows.slice(offset, offset + limit) };
}

/** A downloadable `.sql` template for the selected entity's table. */
export interface BulkTemplate {
  entity: string;
  table: string;
  filename: string;
  sql: string;
}

const BINARY_SQL_TYPES = new Set(['binary', 'varbinary', 'image', 'bytea']);

/**
 * Builds a ready-to-fill INSERT template for the selected entity: every
 * writable column (attributes and column-storage associations), leaving out
 * `id`, Mendix-managed columns, AutoNumber values (which the sequence assigns)
 * and binary columns the import cannot write. The row values start as NULL;
 * the file can be filled in and uploaded straight back to Bulk import.
 */
export async function bulkTemplate(db: MendixDb, entity: string): Promise<BulkTemplate> {
  const table = await readTargetTable(db, entity);
  const detail = await entityDetail(db, entity);

  const columns: string[] = [];
  const seen = new Set<string>();
  const addColumn = (column: string) => {
    const key = column.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    columns.push(column);
  };

  for (const attribute of detail.attributes) {
    if (attribute.autoNumber) continue;
    if (attribute.sqlType === '' || BINARY_SQL_TYPES.has(attribute.sqlType.toLowerCase())) continue;
    if (
      MANAGED_COLUMNS.has(attribute.name.toLowerCase()) ||
      MANAGED_COLUMNS.has(attribute.column.toLowerCase())
    ) {
      continue;
    }
    addColumn(attribute.column);
  }
  for (const association of detail.associations) {
    if (association.storage === 1 && association.column !== '') {
      addColumn(association.column);
    }
  }

  if (columns.length === 0) {
    throw new InsertRequestError(`Entity "${entity}" has no writable columns to template`);
  }

  const dialect = db.dialect;
  const tableSql = quoteIdent(dialect, table);
  const columnList = columns.map((column) => quoteIdent(dialect, column)).join(', ');
  const nullValues = columns.map(() => 'NULL').join(', ');
  const sql = [
    '-- insertmendix bulk import template',
    `-- Entity: ${entity} (table ${table})`,
    '-- Replace each NULL with a value, or add more rows to the VALUES list.',
    "-- Write a single quote inside a text value as '' (two single quotes).",
    '-- id and Mendix-managed columns are generated on import and are not listed.',
    `INSERT INTO ${tableSql}`,
    `    (${columnList})`,
    'VALUES',
    `    (${nullValues});`,
    '',
  ].join('\n');
  const filename = `${entity.replace(/[^A-Za-z0-9_.-]/g, '_')}_template.sql`;
  return { entity, table, filename, sql };
}

/** What a completed bulk import wrote. */
export interface BulkImportResult {
  inserted: number;
}

/**
 * Bulk-imports the file's INSERTs for the selected entity: fresh Mendix ids
 * are generated and the rows inserted in one transaction by the direct path.
 */
export async function bulkImport(
  db: MendixDb,
  entity: string,
  sql: string,
  systemUserId: bigint,
  options: DirectInsertOptions = {},
): Promise<InsertResult> {
  const plan = await planBulkImport(db, entity, sql);
  return directInsert(db, entity, plan.rows, systemUserId, options);
}

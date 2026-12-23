import type { MendixDb } from '../db/MendixDb';
import type { RowValues } from '../insert/directInsert';
import { type Dialect, placeholder, quoteIdent } from '../sql/dialect';
import { insertManyStatements } from '../sql/insertBuilder';

/**
 * The staging table for an entity: `staging_` plus the entity name, with every
 * character that is not a letter, digit or underscore replaced by `_` - so
 * `MyModule.Customer` becomes `staging_MyModule_Customer`, one identifier
 * instead of a dotted (schema-qualified) name.
 */
export function stagingTableName(entity: string): string {
  return `staging_${entity.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

/**
 * The columns a set of rows fills: the union of their keys, in first-seen
 * order. That order becomes the staging table's column order, and so the
 * attribute order of the generated import.
 */
export function stagingColumns(rows: RowValues[]): string[] {
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    for (const name of Object.keys(row)) {
      if (!seen.has(name)) {
        seen.add(name);
        columns.push(name);
      }
    }
  }
  return columns;
}

/**
 * The statements that (re)create a staging table: drop it when it exists,
 * then create it with one nullable text column per staged column.
 *
 * Every value is text: the rows editor only produces strings, and the Mendix
 * attribute's own type is what converts them on import. Drop-and-recreate
 * keeps staging idempotent - the table always matches the rows just sent.
 */
export function createStagingTableSql(
  dialect: Dialect,
  table: string,
  columns: string[],
): string[] {
  if (columns.length === 0) {
    throw new Error('createStagingTableSql requires at least one column');
  }
  const quotedTable = quoteIdent(dialect, table);
  const columnType = dialect === 'postgres' ? 'TEXT' : 'NVARCHAR(MAX)';
  const columnList = columns
    .map((column) => `${quoteIdent(dialect, column)} ${columnType} NULL`)
    .join(', ');
  // The table name is sanitised to identifier characters, so it is safe to
  // put inside OBJECT_ID's string literal; quote it for the DDL itself.
  const drop =
    dialect === 'postgres'
      ? `DROP TABLE IF EXISTS ${quotedTable}`
      : `IF OBJECT_ID(N'${table.replace(/'/g, "''")}', N'U') IS NOT NULL DROP TABLE ${quotedTable}`;
  return [drop, `CREATE TABLE ${quotedTable} (${columnList})`];
}

/** What staging wrote: the staging table's name and the number of rows in it. */
export interface StageResult {
  table: string;
  rows: number;
}

/**
 * Creates the staging table for `entity` and inserts `rows` into it, all in
 * the staging database `db` (a separate database from the Mendix one).
 *
 * Values are parameterized; an empty cell becomes NULL, the same "not set"
 * meaning it has on the direct insert path. The table is dropped first, so a
 * second stage of the same entity never mixes old rows or old columns in.
 * Everything runs in one transaction: a failed insert leaves no staging table.
 */
export interface StageRowsOptions {
  /** Called after each staging INSERT batch with the running row count. */
  onProgress?: (processedRows: number, totalRows: number) => void;
}

export async function stageRows(
  db: MendixDb,
  entity: string,
  rows: RowValues[],
  options: StageRowsOptions = {},
): Promise<StageResult> {
  const columns = stagingColumns(rows);
  if (columns.length === 0) {
    throw new Error('stageRows requires at least one row with at least one column');
  }
  const table = stagingTableName(entity);

  // The DDL and the inserts are one unit: a failure halfway must not leave a
  // half-populated staging table that Show script / Run mxcli would import.
  // Both drivers support transactional DDL, so the created table rolls back too.
  return db.transaction(async (tx) => {
    for (const statement of createStagingTableSql(tx.dialect, table, columns)) {
      await tx.execute(statement);
    }

    const values = rows.map((row) =>
      columns.map((column) => {
        const value = row[column];
        return value === undefined || value === '' ? null : value;
      }),
    );
    options.onProgress?.(0, rows.length);
    let processed = 0;
    for (const statement of insertManyStatements(tx.dialect, table, columns, values)) {
      await tx.execute(statement.sql, statement.params);
      processed += statement.rowCount ?? 0;
      options.onProgress?.(Math.min(processed, rows.length), rows.length);
    }

    return { table, rows: rows.length };
  });
}

/**
 * Reads a staging table's column names in table order - the order the
 * attributes were first staged in, which the import keeps.
 */
export async function readStagingColumns(db: MendixDb, table: string): Promise<string[]> {
  const rows = await db.query<{ column_name: string }>(
    `SELECT column_name
FROM information_schema.columns
WHERE table_name = ${placeholder(db.dialect, 1)}
ORDER BY ordinal_position`,
    [table],
  );
  return rows.map((row) => row.column_name);
}

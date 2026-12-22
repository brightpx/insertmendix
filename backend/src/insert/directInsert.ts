import type { MendixDb } from '../db/MendixDb';
import { generateIds } from '../ids/mendixId';
import { toBigInt } from '../metadata/metadata';
import { placeholder } from '../sql/dialect';
import { insertManyStatements, type InsertStatement } from '../sql/insertBuilder';

/**
 * One row's values, keyed by Mendix attribute name - the shape the rows
 * editor produces. An empty string means "not set": the column is left to the
 * database instead of being written as an empty value.
 */
export type RowValues = Record<string, string>;

/** Knobs for the parts of an insert that are not deterministic. */
export interface DirectInsertOptions {
  /** Clock for the managed date columns; defaults to the current time. */
  now?: Date;
  /** 7-bit random suffix for each generated id; defaults to a random value. */
  random?: () => bigint;
}

/** What a direct insert wrote. */
export interface InsertResult {
  inserted: number;
  ids: bigint[];
}

/** The SQL a direct insert will run, and the ids it will assign. */
export interface InsertPlan {
  ids: bigint[];
  /** The row inserts, chunked to stay within the database's statement limits. */
  statements: InsertStatement[];
  /** The sequence updates that keep the assigned ids from being reused. */
  sequenceUpdates: InsertStatement[];
}

/** A request problem the API reports with a specific status code. */
export class InsertRequestError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'InsertRequestError';
  }
}

interface EntityRow {
  id: string;
  table_name: string;
  superentity_id: string | null;
}

interface AttributeRow {
  attribute_name: string;
  column_name: string;
  type: number | string;
  length: number | string | null;
  is_auto_number: boolean | number;
}

interface IdentifierRow {
  id: string;
  short_id: string | number;
  object_sequence: string | number;
}

interface ColumnRow {
  column_name: string;
  data_type: string;
}

interface SequenceRow {
  attribute_name: string;
  attribute_id: string;
  name: string;
  start_value: string | number;
  current_value: string | number | null;
}

/**
 * Columns Mendix maintains itself, by role. Their names differ between Mendix
 * versions, so each role lists the candidates; the first one the table
 * actually has is used, matched case-insensitively.
 */
const MANAGED_COLUMNS = {
  created: ['created_date', 'createddate'],
  changed: ['changed_date', 'changeddate'],
  owner: ['owner_id', 'owner', 'system$owner'],
  changedBy: ['changed_by_id', 'changedby', 'system$changedby'],
  version: ['mxobjectversion'],
} as const;

/** SQL types holding true/false values (SQL Server bit, PostgreSQL boolean). */
const BOOLEAN_SQL_TYPES = new Set(['bit', 'boolean', 'bool']);

/** SQL types holding binary data (Mendix Binary attributes): not supported. */
const BINARY_SQL_TYPES = new Set(['binary', 'varbinary', 'image', 'bytea']);

/** A boolean stored as bit (SQL Server) or boolean arrives as 0/1 or true/false. */
function isSet(value: boolean | number): boolean {
  return value === true || value === 1;
}

/** Everything about one entity that a direct insert needs. */
interface InsertTarget {
  table: string;
  /** The `mendixsystem$entityidentifier` row id (the sequence lives there). */
  identifierId: string;
  shortId: bigint;
  objectSequence: bigint;
  attributes: AttributeRow[];
  /** Lowercased column name -> the physical column, from INFORMATION_SCHEMA. */
  columns: Map<string, ColumnRow>;
  /** Attribute name -> its `mendixsystem$sequence` row (AutoNumber only). */
  sequences: Map<string, SequenceRow>;
}

/**
 * Reads one entity's insert metadata: its table, attributes, id sequence,
 * physical columns and AutoNumber sequences. Every identifier comes from
 * metadata and the entity name travels as a parameter.
 */
async function readTarget(db: MendixDb, entityName: string): Promise<InsertTarget> {
  const param = (index: number) => placeholder(db.dialect, index);

  const entityRows = await db.query<EntityRow>(
    `SELECT id, table_name, superentity_id
FROM mendixsystem$entity
WHERE entity_name = ${param(1)}`,
    [entityName],
  );
  const entity = entityRows[0];
  if (entity === undefined) {
    throw new InsertRequestError(`Unknown entity "${entityName}"`, 404);
  }
  if (entity.superentity_id !== null && entity.superentity_id !== undefined) {
    throw new InsertRequestError(
      `Entity "${entityName}" is a specialization; inserting across its whole chain is not supported yet`,
    );
  }

  const attributeRows = await db.query<AttributeRow>(
    `SELECT attribute_name, column_name, type, length, is_auto_number
FROM mendixsystem$attribute
WHERE entity_id = ${param(1)}
ORDER BY attribute_name`,
    [entity.id],
  );

  const identifierRows = await db.query<IdentifierRow>(
    `SELECT id, short_id, object_sequence
FROM mendixsystem$entityidentifier
WHERE id = ${param(1)}`,
    [entity.id],
  );
  const identifier = identifierRows[0];
  if (identifier === undefined) {
    throw new InsertRequestError(`Entity "${entityName}" has no id sequence`);
  }

  // The physical columns decide which managed columns exist and how boolean
  // values are stored; the Mendix metadata alone does not list them.
  const columnRows = await db.query<ColumnRow>(
    `SELECT c.column_name, c.data_type
FROM information_schema.columns c
JOIN mendixsystem$entity e ON c.table_name = e.table_name
WHERE e.entity_name = ${param(1)}`,
    [entityName],
  );

  const sequenceRows = await db.query<SequenceRow>(
    `SELECT a.attribute_name, s.attribute_id, s.name, s.start_value, s.current_value
FROM mendixsystem$sequence s
JOIN mendixsystem$attribute a ON s.attribute_id = a.id
WHERE a.entity_id = ${param(1)}`,
    [entity.id],
  );

  return {
    table: entity.table_name,
    identifierId: identifier.id,
    shortId: toBigInt(identifier.short_id, 'short_id'),
    objectSequence: toBigInt(identifier.object_sequence, 'object_sequence'),
    attributes: attributeRows,
    columns: new Map(columnRows.map((row) => [row.column_name.toLowerCase(), row])),
    sequences: new Map(sequenceRows.map((row) => [row.attribute_name, row])),
  };
}

/** The physical column for a managed role, when the table has one. */
function managedColumn(target: InsertTarget, candidates: readonly string[]): ColumnRow | undefined {
  for (const candidate of candidates) {
    const column = target.columns.get(candidate);
    if (column !== undefined) return column;
  }
  return undefined;
}

/** One output column and how to compute its value for a row. */
interface ColumnSource {
  column: string;
  value: (row: RowValues, index: number) => unknown;
}

/**
 * Turns one cell into the value the driver should send. Booleans are the only
 * type that needs it: `'true'` is not a SQL Server bit, a real boolean is.
 */
function coerceValue(attribute: AttributeRow, sqlType: string, raw: string | undefined): unknown {
  if (raw === undefined || raw === '') return null;
  if (BOOLEAN_SQL_TYPES.has(sqlType.toLowerCase())) {
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
    throw new InsertRequestError(
      `Attribute "${attribute.attribute_name}" expects true or false, got "${raw}"`,
    );
  }
  return raw;
}

/**
 * Reads the entity's metadata and sequence, then builds every statement a
 * direct insert would run - without running anything. The ids are a snapshot:
 * another writer may take the same sequence numbers before the caller
 * executes, which is why {@link directInsert} re-plans inside its transaction.
 */
async function planInsert(
  db: MendixDb,
  entityName: string,
  rows: RowValues[],
  systemUserId: bigint | undefined,
  options: DirectInsertOptions,
): Promise<InsertPlan> {
  if (rows.length === 0) {
    throw new InsertRequestError('At least one row is required');
  }

  const target = await readTarget(db, entityName);
  const now = options.now ?? new Date();
  const ids = generateIds(target.shortId, target.objectSequence, rows.length, options.random);
  const attributes = new Map(target.attributes.map((attribute) => [attribute.attribute_name, attribute]));

  for (const row of rows) {
    for (const [name, value] of Object.entries(row)) {
      // Untouched cells arrive as empty strings, not as a value.
      if (value !== '' && !attributes.has(name)) {
        throw new InsertRequestError(`Unknown attribute "${name}" for entity "${entityName}"`);
      }
    }
  }

  const param = (index: number) => placeholder(db.dialect, index);
  const sources = new Map<string, ColumnSource>();
  const sequenceUpdates: InsertStatement[] = [];

  sources.set('id', { column: 'id', value: (_row, index) => ids[index] });

  for (const attribute of target.attributes) {
    const column = target.columns.get(attribute.column_name.toLowerCase());
    const hasValue = rows.some((row) => (row[attribute.attribute_name] ?? '') !== '');
    if (column === undefined) {
      if (hasValue) {
        throw new InsertRequestError(
          `Attribute "${attribute.attribute_name}" has no column in table "${target.table}"`,
        );
      }
      continue;
    }

    if (isSet(attribute.is_auto_number)) {
      // AutoNumber values come from the Mendix sequence, never from the user.
      const sequence = target.sequences.get(attribute.attribute_name);
      if (sequence === undefined) {
        throw new InsertRequestError(
          `AutoNumber attribute "${attribute.attribute_name}" has no sequence`,
        );
      }
      const start = toBigInt(sequence.start_value, 'start_value');
      const current =
        sequence.current_value === null ? 0n : toBigInt(sequence.current_value, 'current_value');
      // The runtime assigns max(start_value, current_value + 1).
      const first = current + 1n > start ? current + 1n : start;
      const values = Array.from({ length: rows.length }, (_, index) => first + BigInt(index));
      const last = values[values.length - 1]!;
      sequenceUpdates.push({
        sql: `UPDATE mendixsystem$sequence SET current_value = ${param(1)} WHERE attribute_id = ${param(2)}`,
        params: [last.toString(), sequence.attribute_id],
      });
      sources.set(column.column_name.toLowerCase(), {
        column: column.column_name,
        value: (_row, index) => values[index],
      });
      continue;
    }

    if (BINARY_SQL_TYPES.has(column.data_type.toLowerCase())) {
      if (hasValue) {
        throw new InsertRequestError(
          `Attribute "${attribute.attribute_name}" is binary, which is not supported`,
        );
      }
      continue;
    }

    if (!hasValue) {
      // Not filled in anywhere: leave the column to the database.
      continue;
    }
    sources.set(column.column_name.toLowerCase(), {
      column: column.column_name,
      value: (row) => coerceValue(attribute, column.data_type, row[attribute.attribute_name]),
    });
  }

  // Managed columns are written last and win over an attribute of the same
  // name (Mendix's createdDate attribute is the createddate column).
  const created = managedColumn(target, MANAGED_COLUMNS.created);
  if (created !== undefined) {
    sources.set(created.column_name.toLowerCase(), { column: created.column_name, value: () => now });
  }
  const changed = managedColumn(target, MANAGED_COLUMNS.changed);
  if (changed !== undefined) {
    sources.set(changed.column_name.toLowerCase(), { column: changed.column_name, value: () => now });
  }
  const owner = managedColumn(target, MANAGED_COLUMNS.owner);
  if (owner !== undefined) {
    sources.set(owner.column_name.toLowerCase(), {
      column: owner.column_name,
      value: () => systemUserId ?? null,
    });
  }
  const changedBy = managedColumn(target, MANAGED_COLUMNS.changedBy);
  if (changedBy !== undefined) {
    sources.set(changedBy.column_name.toLowerCase(), {
      column: changedBy.column_name,
      value: () => systemUserId ?? null,
    });
  }
  const version = managedColumn(target, MANAGED_COLUMNS.version);
  if (version !== undefined) {
    sources.set(version.column_name.toLowerCase(), { column: version.column_name, value: () => 1 });
  }

  const planned = [...sources.values()];
  const columns = planned.map((source) => source.column);
  const values = rows.map((row, index) => planned.map((source) => source.value(row, index)));
  const statements = insertManyStatements(db.dialect, target.table, columns, values);

  sequenceUpdates.unshift({
    sql: `UPDATE mendixsystem$entityidentifier SET object_sequence = ${param(1)} WHERE id = ${param(2)}`,
    params: [(target.objectSequence + BigInt(rows.length)).toString(), target.identifierId],
  });

  return { ids, statements, sequenceUpdates };
}

/**
 * Inserts `rows` into the Mendix database in one transaction: read the
 * entity's `object_sequence`, compute the ids, insert the rows (with the
 * managed columns filled) and advance the sequence. Any failure rolls back
 * every part of it - the rows and the sequence cannot land separately.
 *
 * The Mendix application must be stopped: its runtime allocates ids from the
 * same sequence.
 */
export async function directInsert(
  db: MendixDb,
  entity: string,
  rows: RowValues[],
  systemUserId: bigint,
  options: DirectInsertOptions = {},
): Promise<InsertResult> {
  return db.transaction(async (tx) => {
    // Planned inside the transaction so the ids come from the current
    // sequence, not from a preview taken earlier.
    const plan = await planInsert(tx, entity, rows, systemUserId, options);
    for (const statement of [...plan.statements, ...plan.sequenceUpdates]) {
      await tx.execute(statement.sql, statement.params);
    }
    return { inserted: plan.ids.length, ids: plan.ids };
  });
}

/**
 * Builds the SQL and ids a direct insert would use, without writing anything.
 * Advisory only: the ids are a snapshot of the sequence at this moment.
 */
export async function previewInsert(
  db: MendixDb,
  entity: string,
  rows: RowValues[],
  systemUserId?: bigint,
  options: DirectInsertOptions = {},
): Promise<InsertPlan> {
  return planInsert(db, entity, rows, systemUserId, options);
}

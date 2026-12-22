import type { MendixDb } from '../db/MendixDb';
import { placeholder } from '../sql/dialect';

/** One entity as listed from `mendixsystem$entity`. */
export interface EntitySummary {
  entityName: string;
  tableName: string;
  /** True when the entity specializes another (`superentity_id` is set). */
  specialization: boolean;
}

/** One attribute from `mendixsystem$attribute`. */
export interface AttributeMeta {
  name: string;
  column: string;
  /** Mendix's attribute type number. */
  type: number;
  length: number | null;
  autoNumber: boolean;
  /**
   * The database column's type as reported by `INFORMATION_SCHEMA.COLUMNS`
   * (`DATA_TYPE`, e.g. `character varying`, `int`, `bit`). Empty when the
   * metadata names a column the table does not have.
   */
  sqlType: string;
}

/** One association from `mendixsystem$association`. */
export interface AssociationMeta {
  name: string;
  /** 1 = stored as a column, 2 = stored in a junction table. */
  storage: 1 | 2;
  table: string;
  /** Empty when the association has no column on that side. */
  parentColumn: string;
  childColumn: string;
  /**
   * The foreign-key column on this entity's table, when the association is
   * stored as a column there. Empty for junction storage and when the column
   * lives on the other entity's table - nothing on this entity's row to edit.
   */
  column: string;
}

/** Everything the UI needs for one entity. */
export interface EntityDetail {
  attributes: AttributeMeta[];
  associations: AssociationMeta[];
  shortId: bigint;
  objectSequence: bigint;
}

interface EntityRow {
  entity_name: string;
  table_name: string;
  superentity_id: string | number | null;
}

interface AttributeRow {
  attribute_name: string;
  column_name: string;
  type: number | string;
  length: number | string | null;
  is_auto_number: boolean | number;
}

interface ColumnRow {
  column_name: string;
  data_type: string;
}

interface AssociationRow {
  association_name: string;
  table_name: string;
  parent_column_name: string | null;
  child_column_name: string | null;
  storage_format: number | string;
  entity_table: string;
}

interface IdentifierRow {
  short_id: string | number | bigint;
  object_sequence: string | number | bigint;
}

/**
 * 64-bit values arrive as strings from both drivers; convert them exactly.
 * Shared with the insert path, which reads sequences and identifiers too.
 */
export function toBigInt(value: unknown, field: string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  throw new Error(`Expected an integer for ${field}, got ${String(value)}`);
}

function toStorageFormat(value: number | string): 1 | 2 {
  const storage = Number(value);
  if (storage !== 1 && storage !== 2) {
    throw new Error(`Unsupported association storage_format: ${String(value)}`);
  }
  return storage;
}

/**
 * Lists every entity in the connected Mendix database. Specializations are
 * included but flagged, so the UI can disable them with a reason.
 */
export async function listEntities(db: MendixDb): Promise<EntitySummary[]> {
  const rows = await db.query<EntityRow>(
    `SELECT entity_name, table_name, superentity_id
FROM mendixsystem$entity
ORDER BY entity_name`,
  );
  return rows.map((row) => ({
    entityName: row.entity_name,
    tableName: row.table_name,
    specialization: row.superentity_id !== null && row.superentity_id !== undefined,
  }));
}

/**
 * Reads one entity's attributes, associations and id source. The entity is
 * identified by name and always passed as a parameter, never spliced into SQL.
 */
export async function entityDetail(db: MendixDb, entityName: string): Promise<EntityDetail> {
  const param = placeholder(db.dialect, 1);

  const attributeRows = await db.query<AttributeRow>(
    `SELECT a.attribute_name, a.column_name, a.type, a.length, a.is_auto_number
FROM mendixsystem$attribute a
JOIN mendixsystem$entity e ON a.entity_id = e.id
WHERE e.entity_name = ${param}
ORDER BY a.attribute_name`,
    [entityName],
  );

  // The physical column types live in INFORMATION_SCHEMA, not in Mendix's
  // metadata. The entity table is found through mendixsystem$entity, so this
  // stays one parameterized statement (the table name is never spliced in).
  // A table name that exists in more than one schema could repeat a column;
  // the map below keeps the last value, which is good enough for display.
  const columnRows = await db.query<ColumnRow>(
    `SELECT c.column_name, c.data_type
FROM information_schema.columns c
JOIN mendixsystem$entity e ON c.table_name = e.table_name
WHERE e.entity_name = ${param}`,
    [entityName],
  );
  const sqlTypes = new Map(
    columnRows.map((row) => [row.column_name.toLowerCase(), row.data_type]),
  );

  const associationRows = await db.query<AssociationRow>(
    `SELECT a.association_name, a.table_name, a.parent_column_name, a.child_column_name, a.storage_format, e.table_name AS entity_table
FROM mendixsystem$association a
JOIN mendixsystem$entity e ON a.parent_entity_id = e.id OR a.child_entity_id = e.id
WHERE e.entity_name = ${param}
ORDER BY a.association_name`,
    [entityName],
  );

  const identifierRows = await db.query<IdentifierRow>(
    `SELECT i.short_id, i.object_sequence
FROM mendixsystem$entityidentifier i
JOIN mendixsystem$entity e ON i.id = e.id
WHERE e.entity_name = ${param}`,
    [entityName],
  );

  const identifier = identifierRows[0];
  if (identifier === undefined) {
    throw new Error(`No identifier row for entity "${entityName}"`);
  }

  return {
    attributes: attributeRows.map((row) => ({
      name: row.attribute_name,
      column: row.column_name,
      type: Number(row.type),
      length: row.length === null ? null : Number(row.length),
      autoNumber: Boolean(row.is_auto_number),
      sqlType: sqlTypes.get(row.column_name.toLowerCase()) ?? '',
    })),
    associations: associationRows.map((row) => {
      const storage = toStorageFormat(row.storage_format);
      const childColumn = row.child_column_name ?? '';
      // Verified against a real Mendix database: for column storage the FK
      // lives on the parent entity's table (child_column_name holds the other
      // entity's ids); a junction association has no column on either entity.
      const onThisTable = row.table_name.toLowerCase() === row.entity_table.toLowerCase();
      return {
        name: row.association_name,
        storage,
        table: row.table_name,
        parentColumn: row.parent_column_name ?? '',
        childColumn,
        column: storage === 1 && onThisTable ? childColumn : '',
      };
    }),
    shortId: toBigInt(identifier.short_id, 'short_id'),
    objectSequence: toBigInt(identifier.object_sequence, 'object_sequence'),
  };
}

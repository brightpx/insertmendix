import type { MendixDb } from '../db/MendixDb';
import { placeholder, quoteIdent } from '../sql/dialect';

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

/** One user of the Mendix app, as the system-user picker lists them. */
export interface SystemUserSummary {
  /** The Mendix object id, a decimal string (64-bit values do not fit JSON numbers). */
  id: string;
  name: string;
}

/** One page of System.User rows plus whether more exist after it. */
export interface SystemUserPage {
  users: SystemUserSummary[];
  hasMore: boolean;
}

const USER_PAGE_DEFAULT = 20;
const USER_PAGE_MAX = 50;

/** Escapes LIKE wildcards so a search for "_" or "%" matches those characters. */
function likePattern(search: string): string {
  return `%${search.toLowerCase().replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/**
 * Searches the connected Mendix app's `System.User` table lazily: one page
 * matched by user name or id. The table name comes from the entity metadata;
 * the search pattern travels as a parameter and the page bounds are clamped
 * integers, so no user input is spliced into SQL.
 */
export async function listSystemUsers(
  db: MendixDb,
  options: { search?: string; limit?: number; offset?: number } = {},
): Promise<SystemUserPage> {
  const entityRows = await db.query<{ table_name: string }>(
    `SELECT table_name FROM mendixsystem$entity WHERE entity_name = ${placeholder(db.dialect, 1)}`,
    ['System.User'],
  );
  const table = entityRows[0]?.table_name;
  if (table === undefined) {
    return { users: [], hasMore: false };
  }

  const search = (options.search ?? '').trim();
  const requestedLimit = options.limit ?? USER_PAGE_DEFAULT;
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(Math.max(Math.trunc(requestedLimit), 1), USER_PAGE_MAX)
    : USER_PAGE_DEFAULT;
  const requestedOffset = options.offset ?? 0;
  const offset = Number.isFinite(requestedOffset) ? Math.max(Math.trunc(requestedOffset), 0) : 0;

  const tableSql = quoteIdent(db.dialect, table);
  const idSql = quoteIdent(db.dialect, 'id');
  const nameSql = quoteIdent(db.dialect, 'name');
  const wanted = limit + 1;
  const pattern = likePattern(search);

  interface UserRow {
    id: unknown;
    name: unknown;
  }
  let rows: UserRow[];
  if (db.dialect === 'sqlserver') {
    const p = placeholder('sqlserver', 1);
    rows = await db.query<UserRow>(
      `SELECT ${idSql} AS id, ${nameSql} AS name
FROM ${tableSql}
WHERE LOWER(${nameSql}) LIKE ${p} ESCAPE '\\' OR CAST(${idSql} AS VARCHAR(30)) LIKE ${p} ESCAPE '\\'
ORDER BY ${nameSql}, ${idSql}
OFFSET ${offset} ROWS FETCH NEXT ${wanted} ROWS ONLY`,
      [pattern],
    );
  } else {
    const p = placeholder('postgres', 1);
    rows = await db.query<UserRow>(
      `SELECT ${idSql} AS id, ${nameSql} AS name
FROM ${tableSql}
WHERE LOWER(${nameSql}) LIKE ${p} ESCAPE '\\' OR CAST(${idSql} AS TEXT) LIKE ${p} ESCAPE '\\'
ORDER BY ${nameSql}, ${idSql}
LIMIT ${wanted} OFFSET ${offset}`,
      [pattern],
    );
  }

  const users = rows.slice(0, limit).map((row) => ({
    id: toBigInt(row.id, 'id').toString(),
    name: row.name === null || row.name === undefined ? '' : String(row.name),
  }));
  return { users, hasMore: rows.length > limit };
}

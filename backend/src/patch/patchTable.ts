import type { MendixDb } from '../db/MendixDb';
import { decodeId, encodeId } from '../ids/mendixId';
import { toBigInt } from '../metadata/metadata';
import { type Dialect, placeholder, quoteIdent } from '../sql/dialect';

/**
 * Patches the ids of one entity table: every row whose id is structurally
 * invalid gets a fresh id from the entity's own sequence, and every reference
 * to the old id is rewritten in the same transaction. Rows are never deleted.
 */

/** Why a row's id was flagged. */
export type PatchProblem = 'undecodable' | 'wrong-short-id' | 'duplicate';

/** One flagged row of the entity table. */
export interface InvalidId {
  /** The stored id as text - the raw value when it is not an id at all. */
  id: string;
  problems: PatchProblem[];
  /** The valid Mendix id the patch proposes for this row. */
  newId: bigint;
}

/** The read-only scan behind the patch: how many rows, which are invalid. */
export interface PatchPreview {
  /** Rows read from the entity table. */
  checked: number;
  invalid: InvalidId[];
}

/** What a completed patch wrote. */
export interface PatchResult {
  /** Rows whose id was rewritten. */
  patched: number;
}

/** Knobs for the parts of a patch that are not deterministic. */
export interface PatchOptions {
  /** 7-bit random suffix for each assigned id; defaults to a random value. */
  random?: () => bigint;
}

/** A request problem the API reports with a specific status code. */
export class PatchRequestError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'PatchRequestError';
  }
}

interface EntityRow {
  id: string;
  table_name: string;
  superentity_id: string | null;
}

interface IdentifierRow {
  id: string;
  short_id: string | number | bigint;
  object_sequence: string | number | bigint;
}

interface AssociationRow {
  association_name: string;
  table_name: string;
  parent_entity_id: string;
  child_entity_id: string;
  parent_column_name: string | null;
  child_column_name: string | null;
}

interface ColumnRow {
  table_name: string;
  column_name: string;
}

/** Everything about one entity that a patch needs. */
interface PatchTarget {
  entityId: string;
  table: string;
  /** The `mendixsystem$entityidentifier` row id (the sequence lives there). */
  identifierId: string;
  shortId: bigint;
  /** The next free sequence number. */
  objectSequence: bigint;
}

/** One column that can hold this entity's object ids. */
interface ReferenceColumn {
  table: string;
  column: string;
}

const UNSIGNED_LIMIT = 1n << 64n;
const SIGNED_LIMIT = 1n << 63n;

/**
 * The Mendix id as an unsigned 64-bit value. SQL Server's `bigint` is signed,
 * so an id with the top bit set reads back negative; the Mendix formula never
 * produces a negative id, so the two are the same id.
 */
export function toUnsigned(value: bigint): bigint {
  return value < 0n ? value + UNSIGNED_LIMIT : value;
}

/** An unsigned id as it is stored in a signed SQL bigint column. */
export function toStored(value: bigint): bigint {
  return value >= SIGNED_LIMIT ? value - UNSIGNED_LIMIT : value;
}

/** The default 7-bit random suffix, fresh per assigned id. */
function randomSuffix(): bigint {
  return BigInt(Math.floor(Math.random() * 128));
}

/** Allocates one id from the sequence, as a `PatchRequestError` on overflow. */
function allocateId(shortId: bigint, sequence: bigint, random: () => bigint): bigint {
  try {
    return encodeId(shortId, sequence, random());
  } catch {
    throw new PatchRequestError(
      `The entity's object sequence (${sequence}) is exhausted: no more Mendix ids can be generated`,
    );
  }
}

/**
 * Reads one entity's table, identifier and id source. The entity name travels
 * as a parameter; nothing from the request becomes an identifier.
 */
async function readTarget(db: MendixDb, entityName: string): Promise<PatchTarget> {
  const param = placeholder(db.dialect, 1);

  const entityRows = await db.query<EntityRow>(
    `SELECT id, table_name, superentity_id
FROM mendixsystem$entity
WHERE entity_name = ${param}`,
    [entityName],
  );
  const entity = entityRows[0];
  if (entity === undefined) {
    throw new PatchRequestError(`Unknown entity "${entityName}"`, 404);
  }
  if (entity.superentity_id !== null && entity.superentity_id !== undefined) {
    // A specialization shares its parent's table; patching it would rewrite
    // the ids of the other types stored in the same table.
    throw new PatchRequestError(
      `Entity "${entityName}" is a specialization; patching it is not supported`,
    );
  }

  const identifierRows = await db.query<IdentifierRow>(
    `SELECT id, short_id, object_sequence
FROM mendixsystem$entityidentifier
WHERE id = ${param}`,
    [entity.id],
  );
  const identifier = identifierRows[0];
  if (identifier === undefined) {
    throw new PatchRequestError(`Entity "${entityName}" has no id sequence`);
  }

  return {
    entityId: entity.id,
    table: entity.table_name,
    identifierId: identifier.id,
    shortId: toBigInt(identifier.short_id, 'short_id'),
    objectSequence: toBigInt(identifier.object_sequence, 'object_sequence'),
  };
}

/** One id read from the entity table, parsed when possible. */
interface ScannedRow {
  /** What the database holds, as text. */
  raw: string;
  /** The value as stored, or null when it is not an integer at all. */
  value: bigint | null;
  /** The value as an unsigned 64-bit id (null alongside a null value). */
  unsigned: bigint | null;
  problems: PatchProblem[];
}

/** Reads every id of the entity table, in no particular order. */
async function readIds(db: MendixDb, table: string): Promise<{ raw: string; value: bigint | null }[]> {
  const rows = await db.query<{ id: unknown }>(
    `SELECT ${quoteIdent(db.dialect, 'id')} FROM ${quoteIdent(db.dialect, table)}`,
  );
  return rows.map((row) => {
    const raw = String(row.id);
    try {
      return { raw, value: toBigInt(row.id, 'id') };
    } catch {
      // Not a number: reported as undecodable, never written.
      return { raw, value: null };
    }
  });
}

/**
 * Checks every id against the entity's registered short id and against the
 * rows before it. The first occurrence of a value is not a duplicate; every
 * later one is.
 */
function classify(
  rows: { raw: string; value: bigint | null }[],
  shortId: bigint,
): ScannedRow[] {
  const seen = new Set<bigint>();
  return rows.map((row) => {
    if (row.value === null) {
      return { ...row, unsigned: null, problems: ['undecodable'] };
    }
    const unsigned = toUnsigned(row.value);
    const problems: PatchProblem[] = [];
    let decoded: ReturnType<typeof decodeId> | undefined;
    try {
      decoded = decodeId(unsigned);
    } catch {
      decoded = undefined;
    }
    if (decoded === undefined) {
      problems.push('undecodable');
    } else if (decoded.shortId !== shortId) {
      problems.push('wrong-short-id');
    }
    if (seen.has(unsigned)) {
      problems.push('duplicate');
    }
    seen.add(unsigned);
    return { ...row, unsigned, problems };
  });
}

/** The highest sequence already used by this entity, or -1 when none. */
function highestSequence(rows: ScannedRow[], shortId: bigint): bigint {
  let highest = -1n;
  for (const row of rows) {
    if (row.unsigned === null) continue;
    let decoded: ReturnType<typeof decodeId>;
    try {
      decoded = decodeId(row.unsigned);
    } catch {
      continue;
    }
    if (decoded.shortId === shortId && decoded.sequence > highest) {
      highest = decoded.sequence;
    }
  }
  return highest;
}

/**
 * Every column that can hold this entity's ids: association columns from
 * `mendixsystem$association` plus, for account-like entities, the system
 * columns that reference accounts outside the model's associations.
 *
 * For an association, `parent_column_name` holds parent entity ids and
 * `child_column_name` child entity ids. The `id` column itself is the row's
 * own id, handled separately.
 */
async function readReferenceColumns(db: MendixDb, target: PatchTarget): Promise<ReferenceColumn[]> {
  const param = placeholder(db.dialect, 1);
  const rows = await db.query<AssociationRow>(
    `SELECT association_name, table_name, parent_entity_id, child_entity_id, parent_column_name, child_column_name
FROM mendixsystem$association
WHERE parent_entity_id = ${param} OR child_entity_id = ${param}
ORDER BY association_name`,
    [target.entityId],
  );

  const columns = new Map<string, ReferenceColumn>();
  const add = (table: string, column: string | null) => {
    if (column === null || column === '' || column.toLowerCase() === 'id') return;
    const key = `${table.toLowerCase()}.${column.toLowerCase()}`;
    if (!columns.has(key)) columns.set(key, { table, column });
  };
  for (const row of rows) {
    if (row.parent_entity_id === target.entityId) add(row.table_name, row.parent_column_name);
    if (row.child_entity_id === target.entityId) add(row.table_name, row.child_column_name);
  }
  return [...columns.values()];
}

/** Entities whose ids the Mendix account tables reference. */
const ACCOUNT_ENTITIES = new Set(['system.user', 'system.account']);

/** Columns outside the model's associations that hold account ids. */
const SYSTEM_ACCOUNT_COLUMNS: readonly ReferenceColumn[] = [
  { table: 'mendixsystem$property', column: 'account_id' },
  { table: 'account_role', column: 'account_id' },
  { table: 'password_reset_token', column: 'user_id' },
];

/** Owner/changed-by columns newer Mendix versions store without an association row. */
const ACCOUNT_OWNER_COLUMNS = ['owner_id', 'changed_by_id'];

/** Whether the entity is one whose ids the account tables reference. */
function isAccountLike(entityName: string): boolean {
  return ACCOUNT_ENTITIES.has(entityName.toLowerCase());
}

/**
 * The system account columns this database actually has. They are discovered
 * from INFORMATION_SCHEMA, so a database without them (this Mendix version
 * keeps owner/changed-by in associations instead) simply reports none.
 */
async function readSystemAccountColumns(db: MendixDb): Promise<ReferenceColumn[]> {
  const rows = await db.query<ColumnRow>(
    `SELECT table_name, column_name
FROM information_schema.columns
WHERE (table_name = 'mendixsystem$property' AND column_name = 'account_id')
   OR (table_name = 'account_role' AND column_name = 'account_id')
   OR (table_name = 'password_reset_token' AND column_name = 'user_id')
   OR column_name IN ('owner_id', 'changed_by_id')`,
  );
  const known = new Set(
    SYSTEM_ACCOUNT_COLUMNS.map((entry) => `${entry.table.toLowerCase()}.${entry.column.toLowerCase()}`),
  );
  const columns = new Map<string, ReferenceColumn>();
  for (const row of rows) {
    const key = `${row.table_name.toLowerCase()}.${row.column_name.toLowerCase()}`;
    if (known.has(key) || ACCOUNT_OWNER_COLUMNS.includes(row.column_name.toLowerCase())) {
      columns.set(key, { table: row.table_name, column: row.column_name });
    }
  }
  return [...columns.values()];
}

/** One statement, ready for {@link MendixDb.execute}. */
interface PatchStatement {
  sql: string;
  params: unknown[];
}

/**
 * The statement that rewrites one row's id. `TOP (1)` (SQL Server) or a
 * `ctid` subquery (PostgreSQL) makes it touch exactly one row even when the
 * id is duplicated - a plain `WHERE id = old` would rewrite every copy at
 * once and leave them duplicated under the new id.
 */
function rowIdStatement(dialect: Dialect, table: string, newId: bigint, oldId: bigint): PatchStatement {
  const quotedTable = quoteIdent(dialect, table);
  const id = quoteIdent(dialect, 'id');
  const params = [newId.toString(), oldId.toString()];
  if (dialect === 'postgres') {
    return {
      sql: `UPDATE ${quotedTable} SET ${id} = ${placeholder(dialect, 1)} WHERE ctid = (SELECT ctid FROM ${quotedTable} WHERE ${id} = ${placeholder(dialect, 2)} LIMIT 1)`,
      params,
    };
  }
  return {
    sql: `UPDATE TOP (1) ${quotedTable} SET ${id} = ${placeholder(dialect, 1)} WHERE ${id} = ${placeholder(dialect, 2)}`,
    params,
  };
}

/** The statement that rewrites one reference column from the old id to the new one. */
function referenceStatement(
  dialect: Dialect,
  reference: ReferenceColumn,
  newId: bigint,
  oldId: bigint,
): PatchStatement {
  const column = quoteIdent(dialect, reference.column);
  return {
    sql: `UPDATE ${quoteIdent(dialect, reference.table)} SET ${column} = ${placeholder(dialect, 1)} WHERE ${column} = ${placeholder(dialect, 2)}`,
    params: [newId.toString(), oldId.toString()],
  };
}

/**
 * Scans one entity table without writing anything: how many rows it has and
 * which of them carry an invalid id, with the id the patch would assign.
 * Advisory: ids are recomputed from a fresh sequence read when the patch runs.
 */
export async function previewPatch(
  db: MendixDb,
  entityName: string,
  options: PatchOptions = {},
): Promise<PatchPreview> {
  const target = await readTarget(db, entityName);
  const rows = classify(await readIds(db, target.table), target.shortId);
  const random = options.random ?? randomSuffix;

  let sequence = target.objectSequence;
  const invalid: InvalidId[] = [];
  for (const row of rows) {
    if (row.problems.length === 0) continue;
    invalid.push({ id: row.raw, problems: row.problems, newId: allocateId(target.shortId, sequence, random) });
    sequence += 1n;
  }
  return { checked: rows.length, invalid };
}

/**
 * Repairs the invalid ids of one entity table in a single transaction:
 *
 * - every flagged row gets a fresh id from the entity's sequence;
 * - every reference to a rewritten id (association columns, junction tables,
 *   and the system account columns for account-like entities) is rewritten
 *   too - except for duplicated ids, where one row keeps the old id and its
 *   references must keep pointing at it;
 * - `object_sequence` is left above the highest sequence in use.
 *
 * The caller must type the connected database's name: this rewrites data in
 * place. Nothing is deleted, and any failure rolls the whole patch back.
 *
 * The Mendix application should be stopped: its runtime allocates ids from
 * the same sequence.
 */
export async function patchTable(
  db: MendixDb,
  entityName: string,
  confirmDatabaseName: string,
  options: PatchOptions = {},
): Promise<PatchResult> {
  if (confirmDatabaseName !== db.database) {
    throw new PatchRequestError(
      'confirmDatabaseName does not match the connected database',
      409,
    );
  }
  const random = options.random ?? randomSuffix;

  return db.transaction(async (tx) => {
    const target = await readTarget(tx, entityName);
    const rows = classify(await readIds(tx, target.table), target.shortId);

    // An id that occurs more than once keeps one row: rewriting its references
    // would detach them from the row that keeps it.
    const occurrences = new Map<bigint, number>();
    for (const row of rows) {
      if (row.unsigned !== null) occurrences.set(row.unsigned, (occurrences.get(row.unsigned) ?? 0) + 1);
    }

    const references = await readReferenceColumns(tx, target);
    const systemReferences = isAccountLike(entityName)
      ? await readSystemAccountColumns(tx)
      : [];

    let sequence = target.objectSequence;
    let patched = 0;
    for (const row of rows) {
      if (row.problems.length === 0) continue;
      if (row.value === null || row.unsigned === null) {
        // A non-numeric value cannot be addressed by a WHERE clause: stopping
        // is honest, patching the rest around it would look like a full repair.
        throw new PatchRequestError(
          `Row id "${row.raw}" is not a number: it cannot be patched automatically`,
        );
      }

      const newId = allocateId(target.shortId, sequence, random);
      sequence += 1n;

      const newStored = toStored(newId);
      const rowStatement = rowIdStatement(tx.dialect, target.table, newStored, row.value);
      await tx.execute(rowStatement.sql, rowStatement.params);

      if ((occurrences.get(row.unsigned) ?? 0) === 1) {
        for (const reference of [...references, ...systemReferences]) {
          const statement = referenceStatement(tx.dialect, reference, newStored, row.value);
          await tx.execute(statement.sql, statement.params);
        }
      }
      patched += 1;
    }

    // The sequence must stay above every id the table can still hand out -
    // including ids that were already above the registered sequence.
    const highest = highestSequence(rows, target.shortId);
    let next = target.objectSequence;
    if (highest + 1n > next) next = highest + 1n;
    if (sequence > next) next = sequence;
    if (next > target.objectSequence) {
      const param = (index: number) => placeholder(tx.dialect, index);
      await tx.execute(
        `UPDATE mendixsystem$entityidentifier SET object_sequence = ${param(1)} WHERE id = ${param(2)}`,
        [next.toString(), target.identifierId],
      );
    }

    return { patched };
  });
}

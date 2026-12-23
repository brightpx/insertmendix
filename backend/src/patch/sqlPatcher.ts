import type { MendixDb } from '../db/MendixDb';
import { decodeId, encodeId } from '../ids/mendixId';
import { toBigInt } from '../metadata/metadata';
import { quoteIdent } from '../sql/dialect';
import {
  ACCOUNT_ENTITIES,
  ACCOUNT_OWNER_COLUMNS,
  PatchRequestError,
  SYSTEM_ACCOUNT_COLUMNS,
  toStored,
  toUnsigned,
} from './patchTable';

/**
 * Patches the Mendix object ids carried by an uploaded SQL file.
 *
 * The file is tokenized statement by statement. Only INSERT statements are
 * looked at: a row inserted into a known Mendix entity table has its `id`
 * validated (decode, registered short id, duplicate within the file or the
 * database) and, when invalid, replaced by a fresh id from its entity's
 * sequence. Every later reference to a replaced id - association columns,
 * junction tables, system foreign keys - is rewritten to the same value, so
 * the file keeps inserting consistent objects. The sequence updates are
 * appended to the file, so running it later cannot collide with the runtime.
 *
 * Nothing here writes to the database: the preview only reads.
 */

/** One old id replaced in the file, with the object it belongs to. */
export interface SqlPatchMapping {
  entity: string;
  oldId: string;
  newId: string;
}

/** The corrected file and everything that was changed in it. */
export interface SqlPatchResult {
  patchedSql: string;
  mapping: SqlPatchMapping[];
  /** Statements that were passed through unchanged. */
  unparsed: number;
}

/** Knobs for the parts of a patch that are not deterministic. */
export interface SqlPatchOptions {
  /** 7-bit random suffix for each assigned id; defaults to a random value. */
  random?: () => bigint;
  /** Called while scanning the file with statements processed / total. */
  onProgress?: (processed: number, total: number) => void;
}

/** What executing the patched file ran. */
export interface SqlPatchRunResult {
  /** Statements executed, including the appended sequence updates. */
  executed: number;
}

/* ------------------------------------------------------------------------ */
/* Tokenizer                                                                 */
/* ------------------------------------------------------------------------ */

type TokenKind = 'word' | 'quoted' | 'string' | 'number' | 'opaque' | 'punct' | 'comment' | 'other';

/** One lexical token, with its exact span in the source. */
export interface Token {
  kind: TokenKind;
  /** The token's meaning: an identifier without quotes, a string's content, a number. */
  value: string | bigint;
  /** The exact source text. */
  text: string;
  start: number;
  end: number;
}

const WHITESPACE = /\s/;
const DIGIT = /[0-9]/;
const WORD_START = /[A-Za-z0-9_@#$]/; // digits are handled before this, for numbers
const WORD_PART = /[A-Za-z0-9_@#$]/;

/**
 * Splits SQL text into tokens: single-quoted strings (a doubled quote is an
 * escaped one, and `N'...'` keeps its prefix), bracketed and double-quoted
 * identifiers, numbers (with an optional sign), punctuation, words and
 * comments. Anything else becomes an `other` token, which makes its statement
 * unparsable rather than misread.
 */
function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;

  const push = (kind: TokenKind, value: string | bigint, start: number) => {
    tokens.push({ kind, value, text: source.slice(start, index), start, end: index });
  };

  /** Reads a quoted string; `start` is where its literal begins (the `N` of `N'...'`). */
  const readString = (start: number) => {
    index += 1; // the opening quote
    let value = '';
    while (index < source.length) {
      if (source[index] === "'") {
        if (source[index + 1] === "'") {
          value += "'";
          index += 2;
          continue;
        }
        index += 1;
        break;
      }
      value += source[index];
      index += 1;
    }
    push('string', value, start);
  };

  while (index < source.length) {
    const char = source[index]!;
    const start = index;

    if (WHITESPACE.test(char)) {
      index += 1;
      continue;
    }

    if (char === '-' && source[index + 1] === '-') {
      while (index < source.length && source[index] !== '\n') index += 1;
      push('comment', source.slice(start, index), start);
      continue;
    }

    if (char === '/' && source[index + 1] === '*') {
      const close = source.indexOf('*/', index + 2);
      index = close === -1 ? source.length : close + 2;
      push('comment', source.slice(start, index), start);
      continue;
    }

    if (char === "'") {
      readString(start);
      continue;
    }

    // A national string literal: N'...' - the N must touch the quote.
    if ((char === 'N' || char === 'n') && source[index + 1] === "'") {
      index += 1;
      readString(start);
      continue;
    }

    if (char === '[' || char === '"') {
      const close = char === '[' ? ']' : '"';
      index += 1;
      let value = '';
      while (index < source.length) {
        if (source[index] === close) {
          if (source[index + 1] === close) {
            value += close;
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        value += source[index];
        index += 1;
      }
      push('quoted', value, start);
      continue;
    }

    if (DIGIT.test(char) || ((char === '-' || char === '+') && DIGIT.test(source[index + 1] ?? ''))) {
      index += 1;
      while (index < source.length && DIGIT.test(source[index]!)) index += 1;
      // Hex literals and decimals are values the patcher never rewrites: they
      // stay opaque instead of making their whole statement unparsable.
      if (char === '0' && (source[index] === 'x' || source[index] === 'X')) {
        index += 1;
        while (index < source.length && /[0-9A-Fa-f]/.test(source[index]!)) index += 1;
        push('opaque', source.slice(start, index), start);
        continue;
      }
      if (source[index] === '.' && DIGIT.test(source[index + 1] ?? '')) {
        index += 1;
        while (index < source.length && DIGIT.test(source[index]!)) index += 1;
        push('opaque', source.slice(start, index), start);
        continue;
      }
      const text = source.slice(start, index);
      push('number', BigInt(text.replace(/^\+/, '')), start);
      continue;
    }

    if (char === '(' || char === ')' || char === ',' || char === '.' || char === ';') {
      index += 1;
      push('punct', char, start);
      continue;
    }

    if (WORD_START.test(char)) {
      index += 1;
      while (index < source.length && WORD_PART.test(source[index]!)) index += 1;
      push('word', source.slice(start, index), start);
      continue;
    }

    index += 1;
    push('other', char, start);
  }

  return tokens;
}

/* ------------------------------------------------------------------------ */
/* Statement splitting                                                       */
/* ------------------------------------------------------------------------ */

/** One statement of the file: its tokens and where its text sits in the source. */
export interface RawStatement {
  /** Position of the first token (leading whitespace and comments excluded). */
  bodyStart: number;
  /** Position just after the last token, or the `;` position when terminated. */
  bodyEnd: number;
  terminated: boolean;
  tokens: Token[];
}

/**
 * Groups tokens into statements at `;`. Comments before a statement stay
 * outside it (they are part of the whitespace between statements), so a
 * leading `-- header` comment does not make the statement unparsable.
 */
export function splitStatements(source: string): RawStatement[] {
  const statements: RawStatement[] = [];
  let group: Token[] = [];

  const close = (terminator: Token | undefined) => {
    // Comments at the start of the group are leading noise, not the statement.
    const first = group.findIndex((token) => token.kind !== 'comment');
    if (first !== -1) {
      const kept = group.slice(first);
      statements.push({
        bodyStart: kept[0]!.start,
        bodyEnd: terminator === undefined ? kept[kept.length - 1]!.end : terminator.start,
        terminated: terminator !== undefined,
        tokens: kept,
      });
    }
    group = [];
  };

  for (const token of tokenize(source)) {
    if (token.kind === 'punct' && token.value === ';') {
      close(token);
      continue;
    }
    group.push(token);
  }
  close(undefined);
  return statements;
}

/* ------------------------------------------------------------------------ */
/* INSERT parsing                                                            */
/* ------------------------------------------------------------------------ */

/** A value literal the patcher understands: a string, a number, an opaque literal, NULL or a boolean. */
export type ValueToken = Token & { kind: 'string' | 'number' | 'opaque' | 'word' };

export interface ColumnRef {
  name: string;
  token: Token;
}

/** One parsed `INSERT INTO <table> (<columns>) VALUES (...), ...`. */
export interface ParsedInsert {
  table: string;
  columns: ColumnRef[];
  rows: ValueToken[][];
}

/** One value expression of a row: its tokens and the exact source span they cover. */
export interface ValueCell {
  tokens: Token[];
  start: number;
  end: number;
}

/** One parsed INSERT whose values may be arbitrary expressions, not just literals. */
export interface ParsedInsertExpressions {
  table: string;
  columns: ColumnRef[];
  rows: ValueCell[][];
}

const VALUE_KEYWORDS = new Set(['NULL', 'TRUE', 'FALSE']);

function wordIs(token: Token | undefined, word: string): boolean {
  return token !== undefined && token.kind === 'word' && String(token.value).toUpperCase() === word;
}

function punctIs(token: Token | undefined, punct: string): boolean {
  return token !== undefined && token.kind === 'punct' && token.value === punct;
}

/** The single literal token a cell holds, or undefined when it is an expression. */
function simpleValueToken(cell: ValueCell | undefined): ValueToken | undefined {
  if (cell === undefined || cell.tokens.length !== 1) return undefined;
  const token = cell.tokens[0]!;
  if (token.kind === 'string' || token.kind === 'number' || token.kind === 'opaque') {
    return token as ValueToken;
  }
  if (token.kind === 'word' && VALUE_KEYWORDS.has(String(token.value).toUpperCase())) {
    return token as ValueToken;
  }
  return undefined;
}

/** The single numeric literal a cell holds, or undefined when it is anything else. */
function simpleNumberToken(cell: ValueCell | undefined): Token | undefined {
  const token = simpleValueToken(cell);
  return token !== undefined && token.kind === 'number' ? token : undefined;
}

/**
 * Parses one INSERT with a column list and a VALUES list of arbitrary
 * expressions, tracking parentheses so a function call's commas do not split
 * a value. Returns null when the statement is anything else.
 */
export function parseInsertExpressions(
  tokens: Token[],
  options: { allowEmptyCells?: boolean; allowTrailingComma?: boolean } = {},
): ParsedInsertExpressions | null {
  let index = 0;
  const peek = (): Token | undefined => tokens[index];

  if (!wordIs(peek(), 'INSERT')) return null;
  index += 1;
  if (!wordIs(peek(), 'INTO')) return null;
  index += 1;

  // A possibly schema-qualified name: only its last part identifies the table.
  let table: string | undefined;
  for (;;) {
    const token = peek();
    if (token === undefined || (token.kind !== 'word' && token.kind !== 'quoted')) return null;
    table = String(token.value);
    index += 1;
    if (punctIs(peek(), '.')) {
      index += 1;
      continue;
    }
    break;
  }
  if (table === undefined || !punctIs(peek(), '(')) return null;
  index += 1;

  const columns: ColumnRef[] = [];
  for (;;) {
    const token = peek();
    if (token === undefined || (token.kind !== 'word' && token.kind !== 'quoted')) return null;
    columns.push({ name: String(token.value), token });
    index += 1;
    if (punctIs(peek(), ',')) {
      index += 1;
      continue;
    }
    if (punctIs(peek(), ')')) {
      index += 1;
      break;
    }
    return null;
  }
  if (columns.length === 0 || !wordIs(peek(), 'VALUES')) return null;
  index += 1;

  /** Reads one cell up to a top-level comma or the row's closing paren. */
  function readCell(): { cell: ValueCell; terminator: ',' | ')' } | null {
    const cellTokens: Token[] = [];
    let depth = 0;
    let start: number | undefined;
    let end: number | undefined;
    for (;;) {
      const token = peek();
      if (token === undefined) return null;
      if (punctIs(token, '(')) {
        depth += 1;
      } else if (punctIs(token, ')')) {
        if (depth === 0) {
          if (cellTokens.length === 0) {
            if (!options.allowEmptyCells) return null;
            return { cell: { tokens: [], start: token.start, end: token.start }, terminator: ')' };
          }
          return { cell: { tokens: cellTokens, start: start!, end: end! }, terminator: ')' };
        }
        depth -= 1;
      } else if (punctIs(token, ',') && depth === 0) {
        if (cellTokens.length === 0) {
          if (!options.allowEmptyCells) return null;
          index += 1;
          return { cell: { tokens: [], start: token.start, end: token.start }, terminator: ',' };
        }
        index += 1;
        return { cell: { tokens: cellTokens, start: start!, end: end! }, terminator: ',' };
      }
      if (start === undefined) start = token.start;
      end = token.end;
      cellTokens.push(token);
      index += 1;
    }
  }

  const rows: ValueCell[][] = [];
  for (;;) {
    if (!punctIs(peek(), '(')) return null;
    index += 1;
    const row: ValueCell[] = [];
    for (;;) {
      const read = readCell();
      if (read === null) return null;
      row.push(read.cell);
      if (read.terminator === ',') continue;
      // `)` at depth 0 closes the row; readCell leaves it unconsumed.
      if (!punctIs(peek(), ')')) return null;
      index += 1;
      break;
    }
    if (row.length !== columns.length) return null;
    rows.push(row);
    if (punctIs(peek(), ',')) {
      index += 1;
      // A trailing comma after the last row (and any comments after it) is a
      // common generator quirk; when allowed, the values end there.
      if (
        options.allowTrailingComma &&
        tokens.slice(index).every((token) => token.kind === 'comment')
      ) {
        index = tokens.length;
        break;
      }
      continue;
    }
    break;
  }
  if (rows.length === 0) return null;
  // Anything after the values (OPTION (...), a trailing comment, ...) means
  // the statement is more than it looks: leave it alone.
  if (index !== tokens.length) return null;
  return { table, columns, rows };
}

/**
 * Parses one statement as a plain INSERT with a column list and literal
 * values, or returns null when it is anything else (an UPDATE, a function
 * call in the values, a comment inside, ...). Null means "pass through".
 */
export function parseInsert(tokens: Token[]): ParsedInsert | null {
  const parsed = parseInsertExpressions(tokens);
  if (parsed === null) return null;
  const rows: ValueToken[][] = [];
  for (const row of parsed.rows) {
    const values: ValueToken[] = [];
    for (const cell of row) {
      const token = simpleValueToken(cell);
      if (token === undefined) return null;
      values.push(token);
    }
    rows.push(values);
  }
  return { table: parsed.table, columns: parsed.columns, rows };
}

/* ------------------------------------------------------------------------ */
/* Metadata                                                                  */
/* ------------------------------------------------------------------------ */

interface EntityRow {
  id: string;
  entity_name: string;
  table_name: string;
  superentity_id: string | null;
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

/** One entity with its table and id source. */
interface EntityInfo {
  id: string;
  name: string;
  table: string;
  /** True when the entity has no generalization (it owns its table). */
  base: boolean;
  shortId: bigint;
  objectSequence: bigint;
}

/** The per-table bookkeeping of one patch. */
interface EntityState {
  info: EntityInfo;
  /** Valid short ids for this table: a specialization hierarchy shares one. */
  shortIds: Set<bigint>;
  /** Ids the table already holds; loaded on first use. */
  dbIds: Set<bigint>;
  dbIdsLoaded: boolean;
  /** Ids already inserted by the file, first occurrences and repeats. */
  fileIds: Set<bigint>;
  /** The next sequence number to allocate. */
  cursor: bigint;
  /** Whether the file inserts into this entity's table. */
  touched: boolean;
}

/** The column key shared by the metadata maps: case-insensitive. */
function columnKey(table: string, column: string): string {
  return `${table.toLowerCase()}|${column.toLowerCase()}`;
}

/**
 * Reads every entity with its table, short id and object sequence. The
 * identifier join means an entity without an id source is left out: it cannot
 * be patched.
 */
async function readEntities(db: MendixDb): Promise<EntityInfo[]> {
  const rows = await db.query<EntityRow>(
    `SELECT e.id, e.entity_name, e.table_name, e.superentity_id, i.short_id, i.object_sequence
FROM mendixsystem$entity e
JOIN mendixsystem$entityidentifier i ON i.id = e.id
ORDER BY e.entity_name`,
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.entity_name,
    table: row.table_name,
    base: row.superentity_id === null || row.superentity_id === undefined,
    shortId: toBigInt(row.short_id, 'short_id'),
    objectSequence: toBigInt(row.object_sequence, 'object_sequence'),
  }));
}

/** The system columns that hold account ids, as column keys. */
const SYSTEM_ACCOUNT_KEYS = new Set(
  SYSTEM_ACCOUNT_COLUMNS.map((entry) => columnKey(entry.table, entry.column)),
);

/**
 * Every column that can hold an entity's object ids: association columns
 * (`mendixsystem$association`, junction tables included) plus, for
 * account-like entities, the system columns that reference accounts outside
 * the model's associations. The `id` column is a row's own id, not a
 * reference, so it is left out.
 */
async function readReferenceColumns(
  db: MendixDb,
  entities: EntityInfo[],
): Promise<Map<string, Set<string>>> {
  const known = new Map(entities.map((entity) => [entity.id, entity]));
  const references = new Map<string, Set<string>>();

  const add = (entityId: string, table: string, column: string | null) => {
    if (!known.has(entityId)) return;
    if (column === null || column === '' || column.toLowerCase() === 'id') return;
    const key = columnKey(table, column);
    const set = references.get(entityId) ?? new Set<string>();
    set.add(key);
    references.set(entityId, set);
  };

  const associationRows = await db.query<AssociationRow>(
    `SELECT association_name, table_name, parent_entity_id, child_entity_id, parent_column_name, child_column_name
FROM mendixsystem$association`,
  );
  for (const row of associationRows) {
    add(row.parent_entity_id, row.table_name, row.parent_column_name);
    add(row.child_entity_id, row.table_name, row.child_column_name);
  }

  const accountEntities = entities.filter((entity) =>
    ACCOUNT_ENTITIES.has(entity.name.toLowerCase()),
  );
  if (accountEntities.length > 0) {
    const rows = await db.query<ColumnRow>(
      `SELECT table_name, column_name
FROM information_schema.columns
WHERE (table_name = 'mendixsystem$property' AND column_name = 'account_id')
   OR (table_name = 'account_role' AND column_name = 'account_id')
   OR (table_name = 'password_reset_token' AND column_name = 'user_id')
   OR column_name IN ('owner_id', 'changed_by_id')`,
    );
    for (const row of rows) {
      const key = columnKey(row.table_name, row.column_name);
      if (!SYSTEM_ACCOUNT_KEYS.has(key) && !ACCOUNT_OWNER_COLUMNS.includes(row.column_name.toLowerCase())) {
        continue;
      }
      for (const entity of accountEntities) {
        const set = references.get(entity.id) ?? new Set<string>();
        set.add(key);
        references.set(entity.id, set);
      }
    }
  }

  return references;
}

/** Every id one entity table already holds, as unsigned 64-bit values. */
async function readDbIds(db: MendixDb, table: string): Promise<Set<bigint>> {
  const rows = await db.query<{ id: unknown }>(
    `SELECT ${quoteIdent(db.dialect, 'id')} FROM ${quoteIdent(db.dialect, table)}`,
  );
  const ids = new Set<bigint>();
  for (const row of rows) {
    try {
      ids.add(toUnsigned(toBigInt(row.id, 'id')));
    } catch {
      // A non-numeric stored id cannot collide with a numeric one.
    }
  }
  return ids;
}

/* ------------------------------------------------------------------------ */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------ */

/** The default 7-bit random suffix, fresh per assigned id. */
function randomSuffix(): bigint {
  return BigInt(Math.floor(Math.random() * 128));
}

/** Decodes an id, or undefined when it is not a Mendix id at all. */
function tryDecode(id: bigint): ReturnType<typeof decodeId> | undefined {
  try {
    return decodeId(id);
  } catch {
    return undefined;
  }
}

/** The highest sequence already used by these ids under one of the short ids. */
function highestSequence(ids: Iterable<bigint>, shortIds: Set<bigint>): bigint {
  let highest = -1n;
  for (const id of ids) {
    const decoded = tryDecode(id);
    if (decoded !== undefined && shortIds.has(decoded.shortId) && decoded.sequence > highest) {
      highest = decoded.sequence;
    }
  }
  return highest;
}

/** Whether an id may be kept: it decodes, belongs to the table and is new. */
function isValid(state: EntityState, unsigned: bigint): boolean {
  const decoded = tryDecode(unsigned);
  if (decoded === undefined || !state.shortIds.has(decoded.shortId)) return false;
  if (state.fileIds.has(unsigned)) return false;
  if (state.dbIds.has(unsigned)) return false;
  return true;
}

/** Allocates the next free id from the entity's sequence, skipping used values. */
function allocate(state: EntityState, random: () => bigint, taken: Set<bigint>): bigint {
  for (;;) {
    let id: bigint;
    try {
      id = encodeId(state.info.shortId, state.cursor, random());
    } catch {
      throw new PatchRequestError(
        `The object sequence of "${state.info.name}" (${state.cursor}) is exhausted: no more Mendix ids can be generated`,
      );
    }
    state.cursor += 1n;
    if (!state.dbIds.has(id) && !taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
}

/** Writes an id as a SQL bigint literal: the signed representation, because
 * SQL Server's and PostgreSQL's bigint columns are signed (an unsigned value
 * above 2^63-1 would be out of range). Below 2^63 this is the plain decimal id. */
function formatId(id: bigint): string {
  return toStored(id).toString();
}

/** One token span to replace. */
interface Replacement {
  start: number;
  end: number;
  text: string;
}

/** Applies span replacements to a statement body. */
function applyReplacements(body: string, base: number, replacements: Replacement[]): string {
  let result = body;
  for (const replacement of [...replacements].sort((a, b) => b.start - a.start)) {
    result =
      result.slice(0, replacement.start - base) +
      replacement.text +
      result.slice(replacement.end - base);
  }
  return result;
}

/** Quotes a string as a SQL literal (only metadata ever travels this way). */
function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/* ------------------------------------------------------------------------ */
/* The patch                                                                 */
/* ------------------------------------------------------------------------ */

interface SqlPatchDocument extends SqlPatchResult {
  /** Every statement of the patched file, in execution order. */
  statements: string[];
}

/**
 * Runs the whole patch: reads the metadata once, validates every inserted row,
 * allocates the replacement ids and rewrites the references to them.
 */
async function patchSqlDocument(
  db: MendixDb,
  sql: string,
  options: SqlPatchOptions,
): Promise<SqlPatchDocument> {
  const random = options.random ?? randomSuffix;
  const entities = await readEntities(db);

  // One state per physical table: a specialization hierarchy shares its base
  // table, so the base entity (no superentity) is the one that allocates.
  const states = new Map<string, EntityState>();
  for (const entity of entities) {
    const key = entity.table.toLowerCase();
    const existing = states.get(key);
    if (existing === undefined) {
      states.set(key, {
        info: entity,
        shortIds: new Set([entity.shortId]),
        dbIds: new Set(),
        dbIdsLoaded: false,
        fileIds: new Set(),
        cursor: entity.objectSequence,
        touched: false,
      });
    } else {
      existing.shortIds.add(entity.shortId);
      if (!existing.info.base && entity.base) existing.info = entity;
    }
  }
  const stateByEntityId = new Map<string, EntityState>();
  for (const entity of entities) {
    stateByEntityId.set(entity.id, states.get(entity.table.toLowerCase())!);
  }

  const references = await readReferenceColumns(db, entities);
  // The reverse index: "table|column" -> the entities whose ids can appear there.
  const referenceOwners = new Map<string, Set<string>>();
  for (const [entityId, columns] of references) {
    for (const key of columns) {
      const owners = referenceOwners.get(key) ?? new Set<string>();
      owners.add(entityId);
      referenceOwners.set(key, owners);
    }
  }

  const rawStatements = splitStatements(sql);
  const parsed = rawStatements.map((statement) => parseInsertExpressions(statement.tokens));

  // First pass: every id the file carries, and the highest sequence per
  // entity. Allocation starts above both, so a later statement cannot take an
  // id an earlier allocation picked.
  const allFileIds = new Set<bigint>();
  const fileMaxSequence = new Map<EntityState, bigint>();
  for (const insert of parsed) {
    if (insert === null) continue;
    const state = states.get(insert.table.toLowerCase());
    if (state === undefined) continue;
    const idIndex = insert.columns.findIndex((column) => column.name.toLowerCase() === 'id');
    if (idIndex === -1) continue;
    for (const row of insert.rows) {
      const token = simpleNumberToken(row[idIndex]);
      if (token === undefined) continue;
      const unsigned = toUnsigned(token.value as bigint);
      allFileIds.add(unsigned);
      const decoded = tryDecode(unsigned);
      if (decoded !== undefined && state.shortIds.has(decoded.shortId)) {
        const highest = fileMaxSequence.get(state) ?? -1n;
        if (decoded.sequence > highest) fileMaxSequence.set(state, decoded.sequence);
      }
    }
  }
  for (const [state, highest] of fileMaxSequence) {
    if (highest + 1n > state.cursor) state.cursor = highest + 1n;
  }

  // Second pass: validate, allocate and rewrite, statement by statement.
  const mapping: SqlPatchMapping[] = [];
  /** entity id -> old id -> the new id of its first occurrence. */
  const movedOwners = new Map<string, Map<bigint, bigint>>();
  const output: string[] = [];
  const statements: string[] = [];
  let unparsed = 0;
  let cursor = 0;

  for (const [index, statement] of rawStatements.entries()) {
    const insert = parsed[index] ?? null;
    const leading = sql.slice(cursor, statement.bodyStart);
    const body = sql.slice(statement.bodyStart, statement.bodyEnd);
    cursor = statement.terminated ? statement.bodyEnd + 1 : statement.bodyEnd;

    const state = insert === null ? undefined : states.get(insert.table.toLowerCase());
    const columnOwners =
      insert === null
        ? []
        : insert.columns.map((column) => referenceOwners.get(columnKey(insert.table, column.name)));
    const processable =
      insert !== null &&
      (state !== undefined || columnOwners.some((owners) => owners !== undefined));

    // A numerical id is the only thing that can be validated: when one row's
    // id is not a number the whole statement is passed through untouched, so
    // no state is changed for a statement that is not fully understood.
    const idIndex =
      insert === null ? -1 : insert.columns.findIndex((column) => column.name.toLowerCase() === 'id');
    const idUnsupported =
      state !== undefined &&
      idIndex !== -1 &&
      insert!.rows.some((row) => simpleNumberToken(row[idIndex]) === undefined);

    let rewritten: string | null = null;
    if (processable && !idUnsupported) {
      const replacements: Replacement[] = [];
      if (state !== undefined) {
        state.touched = true;
        if (!state.dbIdsLoaded) {
          state.dbIds = await readDbIds(db, state.info.table);
          state.dbIdsLoaded = true;
        }
      }

      for (const row of insert!.rows) {
        // The row's own id first: a self-reference in the same row then sees it.
        if (state !== undefined && idIndex !== -1) {
          const token = simpleNumberToken(row[idIndex])!;
          const unsigned = toUnsigned(token.value as bigint);
          const valid = isValid(state, unsigned);
          state.fileIds.add(unsigned);
          if (!valid) {
            const newId = allocate(state, random, allFileIds);
            state.fileIds.add(newId);
            mapping.push({
              entity: state.info.name,
              oldId: unsigned.toString(),
              newId: newId.toString(),
            });
            const owner = movedOwners.get(state.info.id) ?? new Map<bigint, bigint>();
            if (!owner.has(unsigned)) owner.set(unsigned, newId);
            movedOwners.set(state.info.id, owner);
            replacements.push({
              start: token.start,
              end: token.end,
              text: formatId(newId),
            });
          }
        }

        // Then the reference columns: an old id that moved earlier in the
        // file is rewritten to its object's new id.
        for (const [columnIndex, column] of insert!.columns.entries()) {
          if (columnIndex === idIndex) continue;
          const owners = columnOwners[columnIndex];
          if (owners === undefined) continue;
          const token = simpleNumberToken(row[columnIndex]);
          if (token === undefined) continue;
          const unsigned = toUnsigned(token.value as bigint);
          let newId: bigint | undefined;
          for (const owner of owners) {
            // A reference can name a specialization; its table's state is the
            // one that holds the moved ids.
            const ownerState = stateByEntityId.get(owner);
            newId = ownerState === undefined ? undefined : movedOwners.get(ownerState.info.id)?.get(unsigned);
            if (newId !== undefined) break;
          }
          if (newId !== undefined) {
            replacements.push({
              start: token.start,
              end: token.end,
              text: formatId(newId),
            });
          }
        }
      }
      rewritten = applyReplacements(body, statement.bodyStart, replacements);
    }

    if (rewritten === null) {
      unparsed += 1;
      rewritten = body;
    }
    output.push(leading, rewritten, statement.terminated ? ';' : '');
    statements.push(rewritten);
    options.onProgress?.(index + 1, rawStatements.length);
  }
  output.push(sql.slice(cursor));

  // The sequence updates: one per touched entity, above every sequence in the
  // file, in the table and above the registered one, so the runtime cannot
  // hand out an id the file just used.
  const sequenceUpdates: string[] = [];
  for (const state of states.values()) {
    if (!state.touched) continue;
    let sequence = state.cursor;
    const dbHighest = state.dbIdsLoaded ? highestSequence(state.dbIds, state.shortIds) : -1n;
    if (dbHighest + 1n > sequence) sequence = dbHighest + 1n;
    if (sequence > state.info.objectSequence) {
      sequenceUpdates.push(
        `UPDATE mendixsystem$entityidentifier SET object_sequence = ${sequence} WHERE id = ${quoteLiteral(state.info.id)}`,
      );
    }
  }

  let patchedSql = output.join('');
  if (sequenceUpdates.length > 0) {
    patchedSql = `${patchedSql.replace(/\s+$/, '')}\n\n${sequenceUpdates.map((update) => `${update};`).join('\n')}\n`;
  }

  return {
    patchedSql,
    mapping,
    unparsed,
    statements: [...statements, ...sequenceUpdates],
  };
}

/**
 * Validates and repairs the Mendix ids in an uploaded SQL file, without
 * writing anything: the returned file carries one consistent old -> new
 * mapping per object and ends with the sequence updates it needs.
 */
export async function patchSql(
  db: MendixDb,
  sql: string,
  options: SqlPatchOptions = {},
): Promise<SqlPatchResult> {
  const document = await patchSqlDocument(db, sql, options);
  return {
    patchedSql: document.patchedSql,
    mapping: document.mapping,
    unparsed: document.unparsed,
  };
}

/**
 * Patches the file and executes every statement of it - rewritten inserts,
 * passed-through statements and the appended sequence updates - in one
 * transaction. The caller must type the connected database's name: this runs
 * arbitrary SQL from the file.
 */
export async function runSqlPatch(
  db: MendixDb,
  sql: string,
  confirmDatabaseName: string,
  options: SqlPatchOptions = {},
): Promise<SqlPatchRunResult> {
  if (confirmDatabaseName !== db.database) {
    throw new PatchRequestError('confirmDatabaseName does not match the connected database', 409);
  }
  options.onProgress?.(0, 2);
  return db.transaction(async (tx) => {
    // Patched inside the transaction so the ids come from the current
    // sequence and the duplicate check sees the current rows.
    const document = await patchSqlDocument(tx, sql, {
      random: options.random,
    });
    options.onProgress?.(1, 2);
    // One batch, not one request per statement: T-SQL variables (DECLARE)
    // live for a batch, so a file that declares @vars and uses them in its
    // INSERTs fails with "Must declare the scalar variable" if split up.
    if (document.statements.length > 0) {
      await tx.execute(document.statements.join(';\n'));
    }
    options.onProgress?.(2, 2);
    return { executed: document.statements.length };
  });
}

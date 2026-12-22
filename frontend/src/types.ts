/**
 * The editor-facing kinds of value an attribute can hold. They are deliberately
 * coarser than Mendix's own attribute types: the rows editor only needs to know
 * which input to render.
 */
export type AttributeKind = 'text' | 'number' | 'boolean' | 'date' | 'enum' | 'unsupported'

/**
 * One attribute of an entity. This mirrors the backend's AttributeMeta (it is
 * duplicated here on purpose: the frontend never imports from the backend
 * workspace).
 */
export interface AttributeMeta {
  name: string
  column: string
  /** Mendix's numeric attribute type code. */
  type: number
  length: number | null
  autoNumber: boolean
  /** The database column's type (INFORMATION_SCHEMA DATA_TYPE, e.g. "int"). */
  sqlType: string
  /**
   * The kind of value the attribute holds, supplied by the caller when it knows
   * better than the SQL type does (an enumeration, for example, is stored as a
   * plain varchar). Overrides the inference from sqlType.
   */
  kind?: AttributeKind
}

/** One row being edited: a stable key plus one value per attribute name. */
export interface RowDraft {
  key: string
  values: Record<string, string>
  /**
   * Values for column-storage associations, keyed by association name. Kept
   * apart from the attribute values because only the direct insert can write
   * them - the mxcli import path maps attributes.
   */
  associations?: Record<string, string>
}

/** SQL types whose values are true/false (SQL Server bit, PostgreSQL boolean). */
const BOOLEAN_TYPES = new Set(['bit', 'boolean', 'bool'])

/** SQL types that hold whole or fractional numbers. */
const NUMBER_TYPES = new Set([
  'int',
  'integer',
  'bigint',
  'smallint',
  'tinyint',
  'decimal',
  'numeric',
  'float',
  'real',
  'double',
  'double precision',
])

/**
 * SQL types that hold a point in time. Matched by prefix so the driver's
 * decorations (timestamp without time zone, datetimeoffset, ...) also count.
 */
const DATE_PREFIXES = ['date', 'time']

/** SQL types that hold text; matched by prefix (character varying, ntext, ...). */
const TEXT_PREFIXES = ['char', 'varchar', 'nchar', 'nvarchar', 'text', 'ntext']

/** SQL types the editor cannot represent: binary data (bytea is PostgreSQL's). */
const UNSUPPORTED_TYPES = new Set(['binary', 'varbinary', 'image', 'bytea'])

/**
 * Maps the database column type to the editor's input kind. Mendix's own
 * numeric type codes are undocumented, but the physical column type is not:
 * INFORMATION_SCHEMA reports it for every attribute.
 *
 * Unknown (or empty) types become 'text' - the safe input, since every value
 * can be typed as text - rather than hiding an attribute we do not understand.
 */
export function attributeKind(sqlType: string): AttributeKind {
  const normalized = sqlType.trim().toLowerCase()
  if (BOOLEAN_TYPES.has(normalized)) return 'boolean'
  if (NUMBER_TYPES.has(normalized)) return 'number'
  if (DATE_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return 'date'
  if (TEXT_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return 'text'
  if (UNSUPPORTED_TYPES.has(normalized)) return 'unsupported'
  return 'text'
}

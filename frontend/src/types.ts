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
  /**
   * The kind of value the attribute holds, supplied by the caller when it knows
   * better than the numeric code does (for example from the column's SQL type).
   * Falls back to attributeKind(type).
   */
  kind?: AttributeKind
}

/** One row being edited: a stable key plus one value per attribute name. */
export interface RowDraft {
  key: string
  values: Record<string, string>
}

/**
 * Numeric Mendix attribute type code -> editor kind. Mendix does not document
 * the numbers it stores in mendixsystem$attribute.type, so none are mapped yet:
 * an unknown code is edited as text instead of being guessed. Add a code here
 * only once it has been confirmed against a real database.
 */
const KIND_BY_TYPE: ReadonlyMap<number, AttributeKind> = new Map()

/**
 * Maps a Mendix attribute type code to the editor's input kind. Undocumented
 * codes become 'text' - the safe input, since every value can be typed as text.
 */
export function attributeKind(type: number): AttributeKind {
  return KIND_BY_TYPE.get(type) ?? 'text'
}

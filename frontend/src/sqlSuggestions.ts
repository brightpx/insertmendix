import type { Completion } from '@codemirror/autocomplete'
import type { EditorView } from '@codemirror/view'
import type { ConsoleColumn, EntitySummary } from './api/client'

/**
 * The SQL to run: the highlighted selection when one is selected, otherwise
 * the whole editor document.
 */
export function runnableSql(
  text: string,
  selection?: { from: number; to: number } | null,
): string {
  if (selection !== undefined && selection !== null && selection.to > selection.from) {
    const selected = text.slice(selection.from, selection.to)
    if (selected.trim() !== '') return selected
  }
  return text
}

/**
 * Drag type under which a sidebar table is carried to the SQL Console:
 * the payload is the physical table name, and dropping it inserts a
 * `SELECT * FROM <table>` statement at the drop point.
 */
export const TABLE_DRAG_TYPE = 'application/x-insertmendix-table'

/** The statement a dropped table becomes. */
export function selectStarSql(tableName: string): string {
  return `SELECT * FROM ${tableName}`
}

/**
 * The text/caret for inserting a dropped table's SELECT * over [from, to):
 * surrounded by spaces when it lands next to non-space text, so it never
 * glues onto neighbouring SQL.
 */
export function droppedSelectStar(
  text: string,
  from: number,
  to: number,
  tableName: string,
): { insert: string; cursor: number } {
  const before = from > 0 ? (text[from - 1] ?? '') : ''
  const after = to < text.length ? (text[to] ?? '') : ''
  const insert = `${before !== '' && !/\s/.test(before) ? ' ' : ''}${selectStarSql(tableName)}${after !== '' && !/\s/.test(after) ? ' ' : ''}`
  return { insert, cursor: from + insert.length }
}

/**
 * Table/column autocomplete for the SQL Console, following the approach of
 * @codemirror/lang-sql's schema completion: keywords come from lang-sql
 * itself, while tables and columns come from the connected database's
 * Mendix catalog (fetched lazily per table by the caller).
 */

const ALIAS_STOP_WORDS = new Set([
  'where', 'group', 'order', 'having', 'limit', 'offset', 'union', 'join',
  'left', 'inner', 'outer', 'cross', 'on', 'set', 'values', 'returning', 'fetch',
])

export const WORD_BEFORE_DOT = /([A-Za-z_][\w$]*)\.([\w$]*)$/
const WORD_AT_CURSOR = /[\w$]+$/

/** Maps table aliases (and table names) mentioned in the SQL to table names. */
export function parseTableAliases(text: string): Map<string, string> {
  const aliases = new Map<string, string>()
  const pattern =
    /\b(?:from|join|update|into)\s+(?:\[?[\w$]+\]?\.)?\[?"?([A-Za-z_][\w$]*)"?\]?(?:\s+(?:as\s+)?([A-Za-z_][\w$]*))?/gi
  for (const match of text.matchAll(pattern)) {
    const table = match[1]!
    aliases.set(table.toLowerCase(), table)
    const alias = match[2]
    if (alias !== undefined && !ALIAS_STOP_WORDS.has(alias.toLowerCase())) {
      aliases.set(alias.toLowerCase(), table)
    }
  }
  return aliases
}

/** Finds the catalog entity a typed name/alias refers to, if any. */
export function resolveEntityForName(
  entities: readonly EntitySummary[],
  name: string,
  aliases: ReadonlyMap<string, string>,
): EntitySummary | undefined {
  const lower = name.toLowerCase()
  const effective = (aliases.get(lower) ?? name).toLowerCase()
  const matches = entities.filter((entity) => {
    const entityLower = entity.entityName.toLowerCase()
    const tableLower = entity.tableName.toLowerCase()
    return (
      entityLower === effective ||
      tableLower === effective ||
      entityLower.endsWith(`.${effective}`) ||
      tableLower.endsWith(`$${effective}`)
    )
  })
  matches.sort((a, b) => a.entityName.length - b.entityName.length)
  return matches[0]
}

/**
 * The entity a query reads from: the first FROM/JOIN table that resolves to
 * the catalog. Used to point the Data Browser grid (and its Commit action)
 * at the queried table instead of whatever table was selected before.
 */
export function resolveQueryEntity(
  text: string,
  entities: readonly EntitySummary[],
): EntitySummary | undefined {
  const aliases = parseTableAliases(text)
  for (const tableName of aliases.values()) {
    const entity = resolveEntityForName(entities, tableName, aliases)
    if (entity !== undefined) return entity
  }
  return undefined
}

/**
 * Auto-aliases a query so column qualifiers resolve instead of erroring:
 * when the text references `cc.active` but the FROM/JOIN table has no alias
 * yet, the qualifier itself (`cc`, the part of `cc$customer` before `$`) is
 * inserted right after that table reference. Already-aliased tables, full
 * table qualifiers and unrelated prefixes are left untouched.
 */
export function applyAutoAliases(
  text: string,
  entities: readonly EntitySummary[],
): string {
  const aliases = parseTableAliases(text)

  // Qualifiers actually referenced (`cc.active`), in first-use order.
  const referenced: { lower: string; original: string }[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(/([A-Za-z_][\w$]*)\s*\.\s*([A-Za-z_][\w$]*)/g)) {
    const original = match[1]!
    const lower = original.toLowerCase()
    if (aliases.has(lower) || seen.has(lower)) continue
    seen.add(lower)
    referenced.push({ lower, original })
  }
  if (referenced.length === 0) return text

  // INTO is deliberately absent: `INSERT INTO t alias (...)` is a syntax
  // error - an auto-alias may only follow FROM/JOIN/UPDATE tables.
  const occurrencePattern =
    /\b(?:from|join|update)\s+((?:\[?[\w$]+\]?\s*\.\s*)?(\[?"?[A-Za-z_][\w$]*"?\]?))(\s+(?:as\s+)?([A-Za-z_][\w$]*))?/gi
  const insertions: { pos: number; text: string }[] = []
  const usedPrefixes = new Set<string>()

  for (const match of text.matchAll(occurrencePattern)) {
    const tableRef = match[2]!
    const alias = match[4]
    const hasAlias =
      alias !== undefined && !ALIAS_STOP_WORDS.has(alias.toLowerCase())
    if (hasAlias) continue

    const clean = tableRef.replace(/[[\]"]/g, '')
    const candidates = new Set<string>([
      clean.toLowerCase(),
      aliasForTable(clean).toLowerCase(),
    ])
    for (const part of clean.split('$')) {
      if (part !== '') candidates.add(part.toLowerCase())
    }
    const resolved = resolveEntityForName(entities, clean, aliases)
    if (resolved !== undefined) {
      const shortName = resolved.entityName.split('.').pop()
      if (shortName !== undefined && shortName !== '') {
        candidates.add(shortName.toLowerCase())
      }
      candidates.add(aliasForTable(resolved.tableName).toLowerCase())
      for (const part of resolved.tableName.split('$')) {
        if (part !== '') candidates.add(part.toLowerCase())
      }
    }

    const prefix = referenced.find(
      (entry) => candidates.has(entry.lower) && !usedPrefixes.has(entry.lower),
    )
    if (prefix === undefined) continue
    usedPrefixes.add(prefix.lower)

    const full = match[0]
    const tableEnd =
      (match.index ?? 0) +
      full.indexOf(tableRef) +
      tableRef.length
    insertions.push({ pos: tableEnd, text: ` ${prefix.original}` })
  }

  if (insertions.length === 0) return text
  insertions.sort((a, b) => b.pos - a.pos)
  let result = text
  for (const insertion of insertions) {
    result =
      result.slice(0, insertion.pos) + insertion.text + result.slice(insertion.pos)
  }
  return result
}

/**
 * Short module-level aliases: the Mendix table prefix before `$` (the module
 * name) is verbose for long modules, so known ones map to a short alias
 * (`administration$channel` -> `am`). Add entries here for other modules.
 */
const MODULE_ALIASES: Readonly<Record<string, string>> = {
  administration: 'am',
}

/**
 * The alias a table gets when it is accepted after FROM/JOIN: the part of
 * the Mendix table name before `$` (`cc$customer` -> `cc`), shortened by
 * {@link MODULE_ALIASES} when the module has one (`administration$channel`
 * -> `am`), so qualifiers like `cc.active` / `am.active` resolve.
 */
export function aliasForTable(tableName: string): string {
  const clean = tableName.replace(/[[\]"]/g, '')
  const prefix = clean.split('$')[0] ?? ''
  if (prefix === '') return clean
  return MODULE_ALIASES[prefix.toLowerCase()] ?? prefix
}

/**
 * Completion apply that inserts the table label, plus its auto alias where
 * the context allows one. After INTO/TABLE no alias may follow the table
 * (`INSERT INTO t alias (...)` is a syntax error), so only the label goes in.
 */
function tableWithAliasApply(
  label: string,
  view: EditorView,
  from: number,
  to: number,
  appendAlias: boolean,
): void {
  const alias = aliasForTable(label)
  const after = view.state.doc.sliceString(to, Math.min(to + 32, view.state.doc.length))
  // Any word after the table that is not a clause keyword is already an
  // alias (whatever spelling it has), so never stack a second one.
  const nextWord = /^\s+([A-Za-z_][\w$]*)/.exec(after)?.[1]?.toLowerCase()
  const alreadyAliased = nextWord !== undefined && !ALIAS_STOP_WORDS.has(nextWord)
  const insert =
    !appendAlias || alias === label || alreadyAliased ? label : `${label} ${alias}`
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
    scrollIntoView: true,
  })
}

/**
 * Whether a table accepted right after the text before `head` may carry an
 * alias: only after FROM/JOIN/UPDATE. After INTO/TABLE an alias is invalid
 * SQL (notably `INSERT INTO t alias (...)`).
 */
function aliasAllowedBefore(head: string): boolean {
  const lastWord = /([A-Za-z]+)$/.exec(head.trimEnd())?.[1]?.toUpperCase() ?? ''
  return ['FROM', 'JOIN', 'UPDATE'].includes(lastWord)
}

function tableCompletions(
  entities: readonly EntitySummary[],
  fragment: string,
  appendAlias = false,
): Completion[] {
  const needle = fragment.toLowerCase()
  return entities
    .filter(
      (entity) =>
        needle === '' ||
        entity.tableName.toLowerCase().includes(needle) ||
        entity.entityName.toLowerCase().includes(needle),
    )
    .sort((a, b) => {
      const rank = (entity: EntitySummary): number => {
        if (entity.tableName.toLowerCase().startsWith(needle)) return 0
        if (entity.entityName.toLowerCase().startsWith(needle)) return 1
        return 2
      }
      return rank(a) - rank(b) || a.entityName.localeCompare(b.entityName)
    })
    .slice(0, 50)
    .map((entity) => {
      const option: Completion = {
        label: entity.tableName,
        detail: entity.entityName,
        type: 'type',
        // Prefix matches outrank substring matches so typing "cc" puts
        // cc$customer above fuzzy matches like ca$condo (cached filtering).
        boost: entity.tableName.toLowerCase().startsWith(needle)
          ? 100
          : entity.entityName.toLowerCase().startsWith(needle)
            ? 60
            : 10,
      }
      if (appendAlias) {
        // Tab/Enter accepting a FROM/JOIN/UPDATE table also appends its alias
        // (`cc$customer` -> `cc$customer cc`) so qualifiers resolve.
        option.apply = (view, _completion, from, to) =>
          tableWithAliasApply(entity.tableName, view, from, to, true)
      }
      return option
    })
}

function columnCompletions(
  columns: readonly ConsoleColumn[],
  fragment: string,
): Completion[] {
  const needle = fragment.toLowerCase()
  return columns
    .filter((column) => column.name.toLowerCase().includes(needle))
    .slice(0, 50)
    .map((column) => ({
      label: column.name,
      detail: column.dataType,
      type: 'property',
      boost: 10,
    }))
}

export interface SqlSuggestionResult {
  from: number
  options: Completion[]
}

/**
 * Computes table/column suggestions for the cursor position (keywords are
 * supplied separately by @codemirror/lang-sql's keyword completion source).
 * Table references are gathered from the whole document, so columns can be
 * suggested in the SELECT list before their FROM clause is reached.
 */
export function computeSqlSuggestions(args: {
  text: string
  pos: number
  entities: readonly EntitySummary[]
  columnsByEntity: ReadonlyMap<string, readonly ConsoleColumn[]>
  explicit?: boolean
}): SqlSuggestionResult | null {
  const { text, pos, entities, columnsByEntity, explicit = false } = args
  const before = text.slice(0, pos)
  const aliases = parseTableAliases(text)

  // After a dot: `cc.` (table search), `dbo.` (schema), `alias.`/`table.` (columns).
  const dotMatch = WORD_BEFORE_DOT.exec(before)
  if (dotMatch) {
    const prefix = dotMatch[1]!
    const fragment = dotMatch[2]!
    const prefixLower = prefix.toLowerCase()
    if (prefixLower === 'dbo' || prefixLower === 'public') {
      // e.g. `FROM dbo.cc` gets the alias; `INSERT INTO dbo.cc` must not.
      const appendAlias = aliasAllowedBefore(
        before.slice(0, pos - fragment.length - prefix.length - 1),
      )
      const options = tableCompletions(entities, fragment, appendAlias)
      return options.length > 0 ? { from: pos - fragment.length, options } : null
    }
    const resolved = resolveEntityForName(entities, prefix, aliases)
    const exact =
      resolved !== undefined &&
      (resolved.entityName.toLowerCase() === prefixLower ||
        resolved.tableName.toLowerCase() === prefixLower ||
        aliases.has(prefixLower))
    if (fragment === '') {
      if (exact && resolved !== undefined) {
        const options = columnCompletions(columnsByEntity.get(resolved.entityName) ?? [], '')
        if (options.length > 0) return { from: pos, options }
      }
      // e.g. `SELECT * FROM cc.` -> tables whose name contains "cc". The dot
      // is inside the replaced range, so each option carries its own apply:
      // returning from=pos keeps the completion filter (word characters)
      // from discarding options whose label cannot match "cc." fuzzily.
      const replaceFrom = pos - prefix.length - 1
      const appendAlias = aliasAllowedBefore(before.slice(0, replaceFrom))
      const options = tableCompletions(entities, prefix).map((option) => ({
        ...option,
        apply: (view: EditorView, _completion: Completion, _from: number, to: number) => {
          tableWithAliasApply(option.label, view, replaceFrom, to, appendAlias)
        },
      }))
      return options.length > 0 ? { from: pos, options } : null
    }
    if (exact && resolved !== undefined) {
      const options = columnCompletions(
        columnsByEntity.get(resolved.entityName) ?? [],
        fragment,
      )
      return options.length > 0 ? { from: pos - fragment.length, options } : null
    }
    // Module prefix with a partial entity name, e.g. `CC.Cust`.
    const needle = `${prefixLower}.${fragment.toLowerCase()}`
    const moduleMatches = entities.filter((entity) =>
      entity.entityName.toLowerCase().includes(needle),
    )
    if (moduleMatches.length > 0) {
      const replaceFrom = pos - prefix.length - 1 - fragment.length
      const appendAlias = aliasAllowedBefore(before.slice(0, replaceFrom))
      return {
        from: pos,
        options: moduleMatches.map((entity) => ({
          label: entity.tableName,
          detail: entity.entityName,
          type: 'type',
          boost: 5,
          apply: (view: EditorView, _completion: Completion, _from: number, to: number) => {
            tableWithAliasApply(entity.tableName, view, replaceFrom, to, appendAlias)
          },
        })),
      }
    }
    if (resolved !== undefined) {
      const options = columnCompletions(
        columnsByEntity.get(resolved.entityName) ?? [],
        fragment,
      )
      return options.length > 0 ? { from: pos - fragment.length, options } : null
    }
    return null
  }

  const wordMatch = WORD_AT_CURSOR.exec(before)
  const fragment = wordMatch?.[0] ?? ''
  const from = pos - fragment.length
  const head = before.slice(0, from).trimEnd()
  const lastWord = /([A-Za-z]+)$/.exec(head)?.[1]?.toUpperCase() ?? ''
  const tableContext = ['FROM', 'JOIN', 'INTO', 'UPDATE', 'TABLE'].includes(lastWord)

  if (tableContext) {
    // INTO/TABLE still suggest tables, but accepting one must not append an
    // alias there - `INSERT INTO t alias (...)` does not parse.
    const options = tableCompletions(entities, fragment, ['FROM', 'JOIN', 'UPDATE'].includes(lastWord))
    return options.length > 0 ? { from, options } : null
  }

  // General position: columns of tables named in the query, plus tables.
  const options: Completion[] = []
  const seenTables = new Set<string>()
  for (const tableName of aliases.values()) {
    const entity = resolveEntityForName(entities, tableName, aliases)
    if (entity === undefined || seenTables.has(entity.entityName)) continue
    seenTables.add(entity.entityName)
    options.push(...columnCompletions(columnsByEntity.get(entity.entityName) ?? [], fragment))
  }
  if (fragment !== '' || explicit) {
    options.push(
      ...tableCompletions(entities, fragment).map((option) => ({
        ...option,
        boost: -5,
      })),
    )
  }
  return options.length > 0 ? { from, options } : null
}

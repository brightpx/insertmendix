/** The database engines insertmendix can talk to. */
export type Dialect = 'postgres' | 'sqlserver';

/** Quotes one identifier part, escaping the dialect's quote character. */
function quotePart(dialect: Dialect, part: string): string {
  return dialect === 'postgres'
    ? `"${part.replace(/"/g, '""')}"`
    : `[${part.replace(/\]/g, ']]')}]`;
}

/**
 * Quotes a possibly dotted identifier, e.g. `schema.table`, one part at a
 * time: `"schema"."table"` for PostgreSQL, `[schema].[table]` for SQL Server.
 *
 * Identifiers come from database metadata, never from user text.
 */
export function quoteIdent(dialect: Dialect, name: string): string {
  return name
    .split('.')
    .map((part) => quotePart(dialect, part))
    .join('.');
}

/** The placeholder for a 1-based parameter index: `$1` or `@p1`. */
export function placeholder(dialect: Dialect, index: number): string {
  return dialect === 'postgres' ? `$${index}` : `@p${index}`;
}

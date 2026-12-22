import type { Dialect } from '../sql/dialect';
import type { MendixDb } from './MendixDb';

/** A SQL pattern: a `RegExp` tested against the statement, or a substring. */
export type SqlPattern = RegExp | string;

/** One statement the fake was asked to run, with its parameters. */
export interface RecordedQuery {
  sql: string;
  params: unknown[];
}

/**
 * In-memory {@link MendixDb} test double.
 *
 * Every statement is answered from the response map: the first pattern, in
 * insertion order, that matches the SQL wins. Register the most specific
 * patterns first, and anchor them (`/FROM mendixsystem\$entity\b/`) so a join
 * in another query does not match the wrong entry. An unmatched statement
 * throws, so a missing registration is a test failure rather than empty rows.
 */
export class FakeMendixDb implements MendixDb {
  readonly dialect: Dialect;
  /** Every statement run against this fake, in order. */
  readonly queries: RecordedQuery[] = [];

  private readonly responses: [SqlPattern, unknown[]][];
  private closed = false;

  constructor(responses: Map<SqlPattern, unknown[]>, dialect: Dialect = 'postgres') {
    this.responses = [...responses.entries()];
    this.dialect = dialect;
  }

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    this.queries.push({ sql, params });
    return this.rows(sql) as T[];
  }

  async execute(sql: string, params: unknown[] = []): Promise<number> {
    this.queries.push({ sql, params });
    return this.rows(sql).length;
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  /** Whether {@link close} has been called. */
  get isClosed(): boolean {
    return this.closed;
  }

  private rows(sql: string): unknown[] {
    for (const [pattern, rows] of this.responses) {
      if (typeof pattern === 'string') {
        if (sql.includes(pattern)) return rows;
      } else {
        pattern.lastIndex = 0;
        if (pattern.test(sql)) return rows;
      }
    }
    throw new Error(`FakeMendixDb: no response registered for SQL:\n${sql}`);
  }
}

/** Creates a {@link FakeMendixDb} from a SQL pattern -> rows map. */
export function fakeMendixDb(
  responses: Map<SqlPattern, unknown[]>,
  dialect: Dialect = 'postgres',
): FakeMendixDb {
  return new FakeMendixDb(responses, dialect);
}

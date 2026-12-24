import type { Dialect } from '../sql/dialect';
import type { DbNotice, MendixDb, QueryOptions } from './MendixDb';

/** A SQL pattern: a `RegExp` tested against the statement, or a substring. */
export type SqlPattern = RegExp | string;

/** One statement the fake was asked to run, with its parameters. */
export interface RecordedQuery {
  sql: string;
  params: unknown[];
}

/** Extra behaviour for a {@link FakeMendixDb}. */
export interface FakeMendixDbOptions {
  /** The database name the fake connection reports. Defaults to `test`. */
  database?: string;
  /**
   * A statement matching this pattern throws after being recorded, the way a
   * real statement fails (a constraint violation, a dead connection, ...).
   */
  failOn?: SqlPattern;
  /**
   * Notices the fake raises for every statement through `options.onNotice`
   * (PostgreSQL NOTICE/WARNING messages).
   */
  notices?: DbNotice[];
}

function matches(pattern: SqlPattern, sql: string): boolean {
  if (typeof pattern === 'string') return sql.includes(pattern);
  pattern.lastIndex = 0;
  return pattern.test(sql);
}

/**
 * In-memory {@link MendixDb} test double.
 *
 * Every statement is answered from the response map: the first pattern, in
 * insertion order, that matches the SQL wins. Register the most specific
 * patterns first, and anchor them (`/FROM mendixsystem\$entity\b/`) so a join
 * in another query does not match the wrong entry. An unmatched statement
 * throws, so a missing registration is a test failure rather than empty rows.
 *
 * Transactions are simulated: {@link committedQueries} only receives the
 * statements of a transaction that committed, so a rolled-back insert leaves
 * no trace there even though {@link queries} still records the attempt.
 */
export class FakeMendixDb implements MendixDb {
  readonly dialect: Dialect;
  readonly database: string;
  /** Every statement run against this fake, in order - committed or not. */
  readonly queries: RecordedQuery[] = [];
  /** The statements that survived (ran outside a transaction, or committed). */
  readonly committedQueries: RecordedQuery[] = [];
  /** How each transaction ended, in order. */
  readonly transactionLog: ('begin' | 'commit' | 'rollback')[] = [];

  private readonly responses: [SqlPattern, unknown[]][];
  private readonly failOn?: SqlPattern;
  private readonly notices: DbNotice[];
  private inTransaction = false;
  private closed = false;

  constructor(
    responses: Map<SqlPattern, unknown[]>,
    dialect: Dialect = 'postgres',
    options: FakeMendixDbOptions = {},
  ) {
    this.responses = [...responses.entries()];
    this.dialect = dialect;
    this.database = options.database ?? 'test';
    this.failOn = options.failOn;
    this.notices = options.notices ?? [];
  }

  async query<T>(sql: string, params: unknown[] = [], options?: QueryOptions): Promise<T[]> {
    this.record(sql, params);
    this.emitNotices(options);
    return this.rows(sql) as T[];
  }

  async execute(sql: string, params: unknown[] = [], options?: QueryOptions): Promise<number> {
    this.record(sql, params);
    this.emitNotices(options);
    return this.rows(sql).length;
  }

  async transaction<T>(work: (tx: MendixDb) => Promise<T>): Promise<T> {
    if (this.inTransaction) {
      throw new Error('FakeMendixDb: nested transactions are not supported');
    }
    this.inTransaction = true;
    this.transactionLog.push('begin');
    const start = this.queries.length;
    try {
      const result = await work(this);
      this.committedQueries.push(...this.queries.slice(start));
      this.transactionLog.push('commit');
      return result;
    } catch (error) {
      this.transactionLog.push('rollback');
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  /** Whether {@link close} has been called. */
  get isClosed(): boolean {
    return this.closed;
  }

  /** Delivers the fake's notices to the caller's listener, if any. */
  private emitNotices(options: QueryOptions | undefined): void {
    if (options?.onNotice === undefined) return;
    for (const notice of this.notices) options.onNotice(notice);
  }

  /** Records a statement, then throws it if it matches {@link failOn}. */
  private record(sql: string, params: unknown[]): void {
    const entry = { sql, params };
    this.queries.push(entry);
    if (!this.inTransaction) this.committedQueries.push(entry);
    if (this.failOn !== undefined && matches(this.failOn, sql)) {
      throw new Error(`FakeMendixDb: statement failed as requested:\n${sql}`);
    }
  }

  private rows(sql: string): unknown[] {
    for (const [pattern, rows] of this.responses) {
      if (matches(pattern, sql)) return rows;
    }
    throw new Error(`FakeMendixDb: no response registered for SQL:\n${sql}`);
  }
}

/** Creates a {@link FakeMendixDb} from a SQL pattern -> rows map. */
export function fakeMendixDb(
  responses: Map<SqlPattern, unknown[]>,
  dialect: Dialect = 'postgres',
  options: FakeMendixDbOptions = {},
): FakeMendixDb {
  return new FakeMendixDb(responses, dialect, options);
}

import type { Dialect } from '../sql/dialect';

/**
 * Everything needed to open a connection to a Mendix application database.
 * Held in memory for the life of a session and never logged or persisted.
 */
export interface ConnectionConfig {
  dialect: Dialect;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  schema?: string;
}

/**
 * The small database surface the rest of the backend depends on: reads
 * ({@link MendixDb.query}), writes ({@link MendixDb.execute}), transactions
 * ({@link MendixDb.transaction}) and closing.
 *
 * Both dialects and the test double implement it, so nothing above this layer
 * knows which driver it is talking to.
 */
export interface MendixDb {
  /** Runs a SELECT and returns its rows. */
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Runs a statement and returns the number of affected rows. */
  execute(sql: string, params?: unknown[]): Promise<number>;
  /**
   * Runs `work` inside one database transaction and resolves with its result:
   * committed when `work` resolves, rolled back when it throws. The database
   * passed to `work` is bound to that single transaction; it must not be used
   * after `work` settles.
   */
  transaction<T>(work: (tx: MendixDb) => Promise<T>): Promise<T>;
  /** Releases every connection held by this instance. */
  close(): Promise<void>;
  dialect: Dialect;
  /** The database this connection points at (the typed insert confirmation). */
  readonly database: string;
}

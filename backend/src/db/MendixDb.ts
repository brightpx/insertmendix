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
 * ({@link MendixDb.query}), writes ({@link MendixDb.execute}) and closing.
 *
 * Both dialects and the test double implement it, so nothing above this layer
 * knows which driver it is talking to.
 */
export interface MendixDb {
  /** Runs a SELECT and returns its rows. */
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Runs a statement and returns the number of affected rows. */
  execute(sql: string, params?: unknown[]): Promise<number>;
  /** Releases every connection held by this instance. */
  close(): Promise<void>;
  dialect: Dialect;
}

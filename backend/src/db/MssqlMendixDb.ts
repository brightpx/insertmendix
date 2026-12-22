import sql from 'mssql';
import type { ConnectionConfig, MendixDb } from './MendixDb';

/**
 * Creates the mssql pool with the error guard every pool needs: an idle
 * connection error is emitted as `'error'` on the pool, and an EventEmitter
 * without an `'error'` listener throws - taking the whole backend down. The
 * pool replaces the failed connection, so there is nothing to recover; the
 * config (and its credentials) is deliberately never logged.
 */
export function createMssqlPool(config: ConnectionConfig): sql.ConnectionPool {
  const pool = new sql.ConnectionPool({
    server: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    options: {
      // Mendix SQL Server instances commonly use a self-signed certificate.
      trustServerCertificate: true,
    },
  });
  pool.on('error', () => {
    // Handled: the pool replaces the failed connection.
  });
  return pool;
}

/** Binds positional values as `@p1`..`@pN` on a request. */
function bindParams(request: sql.Request, params?: unknown[]): sql.Request {
  params?.forEach((value, index) => request.input(`p${index + 1}`, value));
  return request;
}

/**
 * {@link MendixDb} bound to one open SQL Server transaction. Requests must be
 * created from the transaction, not from the pool, or they would run outside
 * it - so this class never touches the pool.
 */
class MssqlTransactionMendixDb implements MendixDb {
  readonly dialect = 'sqlserver' as const;
  private readonly handle: sql.Transaction;

  constructor(transaction: sql.Transaction, readonly database: string) {
    this.handle = transaction;
  }

  async query<T>(sqlText: string, params?: unknown[]): Promise<T[]> {
    const request = bindParams(new sql.Request(this.handle), params);
    const result = await request.query(sqlText);
    return (result.recordset ?? []) as T[];
  }

  async execute(sqlText: string, params?: unknown[]): Promise<number> {
    const request = bindParams(new sql.Request(this.handle), params);
    const result = await request.query(sqlText);
    return result.rowsAffected.reduce((total, count) => total + count, 0);
  }

  async transaction<T>(): Promise<T> {
    throw new Error('Nested transactions are not supported');
  }

  async close(): Promise<void> {
    // The outer transaction owns the connection; it releases it when it ends.
  }
}

/**
 * {@link MendixDb} over the `mssql` driver.
 *
 * The pool connects lazily on the first query. SQL Server has no per-session
 * default schema, so `config.schema` is not applied here: metadata tables are
 * resolved through the login's default schema (normally `dbo`) and entity
 * tables are addressed by the table names Mendix stores in its metadata.
 */
export class MssqlMendixDb implements MendixDb {
  readonly dialect = 'sqlserver' as const;
  readonly database: string;

  private readonly pool: sql.ConnectionPool;
  private connecting: Promise<sql.ConnectionPool> | null = null;

  constructor(config: ConnectionConfig) {
    this.pool = createMssqlPool(config);
    this.database = config.database;
  }

  async query<T>(sqlText: string, params?: unknown[]): Promise<T[]> {
    const request = await this.request(params);
    const result = await request.query(sqlText);
    return (result.recordset ?? []) as T[];
  }

  async execute(sqlText: string, params?: unknown[]): Promise<number> {
    const request = await this.request(params);
    const result = await request.query(sqlText);
    return result.rowsAffected.reduce((total, count) => total + count, 0);
  }

  async transaction<T>(work: (tx: MendixDb) => Promise<T>): Promise<T> {
    const pool = await this.connect();
    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    try {
      const result = await work(new MssqlTransactionMendixDb(transaction, this.database));
      await transaction.commit();
      return result;
    } catch (error) {
      // A failed statement may already have aborted the transaction, in which
      // case ROLLBACK itself errors; the original error is the one that matters.
      await transaction.rollback().catch(() => undefined);
      throw error;
    }
  }

  async close(): Promise<void> {
    // mssql refuses to close a pool mid-connect; let the attempt settle first.
    if (this.connecting !== null) {
      await this.connecting.catch(() => undefined);
    }
    await this.pool.close();
  }

  /** Connects the pool once, retrying after a failed attempt. */
  private async connect(): Promise<sql.ConnectionPool> {
    if (this.connecting === null) {
      this.connecting = this.pool.connect();
      // A failed connect must be retried by the next call, not cached.
      this.connecting.catch(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  /** Builds a request with bound parameters on a pooled connection. */
  private async request(params?: unknown[]): Promise<sql.Request> {
    const pool = await this.connect();
    return bindParams(pool.request(), params);
  }
}

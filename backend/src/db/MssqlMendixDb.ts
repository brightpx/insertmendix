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

  private readonly pool: sql.ConnectionPool;
  private connecting: Promise<sql.ConnectionPool> | null = null;

  constructor(config: ConnectionConfig) {
    this.pool = createMssqlPool(config);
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

  async close(): Promise<void> {
    // mssql refuses to close a pool mid-connect; let the attempt settle first.
    if (this.connecting !== null) {
      await this.connecting.catch(() => undefined);
    }
    await this.pool.close();
  }

  /** Connects the pool once, then builds a request with bound parameters. */
  private async request(params?: unknown[]): Promise<sql.Request> {
    if (this.connecting === null) {
      this.connecting = this.pool.connect();
      // A failed connect must be retried by the next call, not cached.
      this.connecting.catch(() => {
        this.connecting = null;
      });
    }
    const pool = await this.connecting;
    const request = pool.request();
    params?.forEach((value, index) => request.input(`p${index + 1}`, value));
    return request;
  }
}

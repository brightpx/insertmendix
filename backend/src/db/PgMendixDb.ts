import { Pool, type PoolClient } from 'pg';
import { quoteIdent } from '../sql/dialect';
import type { ConnectionConfig, MendixDb } from './MendixDb';

/**
 * {@link MendixDb} over the `pg` driver.
 *
 * `config.schema`, when given, becomes the connection's `search_path`, so
 * unqualified metadata and entity table names resolve in that schema.
 */
export class PgMendixDb implements MendixDb {
  readonly dialect = 'postgres' as const;

  private readonly pool: Pool;
  private readonly schema?: string;
  /** Connections whose search_path has already been set. */
  private readonly prepared = new WeakSet<PoolClient>();

  constructor(config: ConnectionConfig) {
    this.pool = new Pool({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password: config.password,
    });
    this.schema = config.schema;
  }

  async query<T>(sql: string, params?: unknown[]): Promise<T[]> {
    const client = await this.client();
    try {
      const result = await client.query(sql, params);
      return result.rows as T[];
    } finally {
      client.release();
    }
  }

  async execute(sql: string, params?: unknown[]): Promise<number> {
    const client = await this.client();
    try {
      const result = await client.query(sql, params);
      return result.rowCount ?? 0;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /** Checks a connection out of the pool, with its search_path set. */
  private async client(): Promise<PoolClient> {
    const client = await this.pool.connect();
    try {
      if (this.schema !== undefined && !this.prepared.has(client)) {
        // The schema is an identifier from the connection form; quote it.
        await client.query(`SET search_path TO ${quoteIdent('postgres', this.schema)}`);
        this.prepared.add(client);
      }
    } catch (error) {
      client.release(error instanceof Error ? error : undefined);
      throw error;
    }
    return client;
  }
}

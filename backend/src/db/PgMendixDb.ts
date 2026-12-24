import { Pool, type PoolClient } from 'pg';
import { quoteIdent } from '../sql/dialect';
import type { ConnectionConfig, DbNotice, MendixDb, QueryOptions } from './MendixDb';

/**
 * Runs one statement on a pg client with its `notice` events routed to
 * `options.onNotice` (psql-style NOTICE/WARNING messages), detaching the
 * listener afterwards so a pooled client is left exactly as it was found.
 */
function withNotices<T>(
  client: PoolClient,
  options: QueryOptions | undefined,
  work: () => Promise<T>,
): Promise<T> {
  const onNotice = options?.onNotice;
  if (onNotice === undefined) return work();
  const listener = (notice: unknown) => onNotice(notice as DbNotice);
  client.on('notice', listener);
  return work().finally(() => {
    client.removeListener('notice', listener);
  });
}

/**
 * Creates the pg pool with the error guard every pool needs: when an idle
 * client dies (DB restart, network blip, an admin killing sessions) `pg`
 * emits `'error'` on the pool, and an EventEmitter without an `'error'`
 * listener throws - taking the whole backend down. The pool already discards
 * the broken client and opens a new one, so there is nothing to recover; the
 * config (and its credentials) is deliberately never logged.
 */
export function createPgPool(config: ConnectionConfig): Pool {
  const pool = new Pool({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
  });
  pool.on('error', () => {
    // Handled: the pool replaces the failed client.
  });
  return pool;
}

/**
 * {@link MendixDb} bound to one checked-out client inside an open
 * transaction. It deliberately has no pool of its own: every statement must
 * run on the same connection or the transaction would not cover it.
 */
class PgTransactionMendixDb implements MendixDb {
  readonly dialect = 'postgres' as const;

  constructor(
    private readonly client: PoolClient,
    readonly database: string,
  ) {}

  async query<T>(
    sql: string,
    params?: unknown[],
    options?: QueryOptions,
  ): Promise<T[]> {
    return withNotices(this.client, options, async () => {
      const result = await this.client.query(sql, params);
      return result.rows as T[];
    });
  }

  async execute(sql: string, params?: unknown[], options?: QueryOptions): Promise<number> {
    return withNotices(this.client, options, async () => {
      const result = await this.client.query(sql, params);
      return result.rowCount ?? 0;
    });
  }

  async transaction<T>(): Promise<T> {
    throw new Error('Nested transactions are not supported');
  }

  async close(): Promise<void> {
    // The outer transaction owns the client; it releases it when it ends.
  }
}

/**
 * {@link MendixDb} over the `pg` driver.
 *
 * `config.schema`, when given, becomes the connection's `search_path`, so
 * unqualified metadata and entity table names resolve in that schema.
 */
export class PgMendixDb implements MendixDb {
  readonly dialect = 'postgres' as const;
  readonly database: string;

  private readonly pool: Pool;
  private readonly schema?: string;
  /** Connections whose search_path has already been set. */
  private readonly prepared = new WeakSet<PoolClient>();

  constructor(config: ConnectionConfig) {
    this.pool = createPgPool(config);
    this.schema = config.schema;
    this.database = config.database;
  }

  async query<T>(
    sql: string,
    params?: unknown[],
    options?: QueryOptions,
  ): Promise<T[]> {
    const client = await this.client();
    try {
      return await withNotices(client, options, async () => {
        const result = await client.query(sql, params);
        return result.rows as T[];
      });
    } finally {
      client.release();
    }
  }

  async execute(sql: string, params?: unknown[], options?: QueryOptions): Promise<number> {
    const client = await this.client();
    try {
      return await withNotices(client, options, async () => {
        const result = await client.query(sql, params);
        return result.rowCount ?? 0;
      });
    } finally {
      client.release();
    }
  }

  async transaction<T>(work: (tx: MendixDb) => Promise<T>): Promise<T> {
    const client = await this.client();
    try {
      await client.query('BEGIN');
      const result = await work(new PgTransactionMendixDb(client, this.database));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      // A failed statement may already have aborted the transaction, in which
      // case ROLLBACK itself errors; the original error is the one that matters.
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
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

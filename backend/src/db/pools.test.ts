import { describe, expect, it } from 'vitest';
import type { ConnectionConfig } from './MendixDb';
import { createMssqlPool } from './MssqlMendixDb';
import { createPgPool } from './PgMendixDb';

const config: ConnectionConfig = {
  dialect: 'postgres',
  host: 'localhost',
  port: 5432,
  database: 'test',
  user: 'test',
  password: 'test',
};

describe('connection pools', () => {
  it('handles an idle client error on the pg pool', async () => {
    const pool = createPgPool(config);
    expect(() => pool.emit('error', new Error('idle client terminated'))).not.toThrow();
    await pool.end();
  });

  it('handles an idle connection error on the mssql pool', async () => {
    const pool = createMssqlPool({ ...config, dialect: 'sqlserver', port: 1433 });
    expect(() => pool.emit('error', new Error('idle connection reset'))).not.toThrow();
    await pool.close();
  });
});

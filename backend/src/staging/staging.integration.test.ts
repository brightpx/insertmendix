import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import type { MendixDb } from '../db/MendixDb';
import { MssqlMendixDb } from '../db/MssqlMendixDb';
import { readStagingColumns, stageRows } from './staging';

/**
 * Opt-in integration test against the real SQL Server staging database
 * (`insertmendix_staging` on the owner's test instance).
 *
 * The connection lives in the git-ignored `.env` at the repository root;
 * without it the suite skips cleanly. It only touches its own probe table,
 * which it drops at the end. Credentials are never printed.
 */

/** Walks up from the working directory to the first `.env`. */
function findEnvFile(): string | undefined {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const candidate = resolve(dir, '.env');
    if (existsSync(candidate)) return candidate;
    if (dirname(dir) === dir) return undefined;
  }
}

const envFile = findEnvFile();
if (envFile !== undefined) {
  process.loadEnvFile(envFile);
  // loadEnvFile never overrides a variable that already exists, and Windows
  // always defines USERNAME - so let the file's own values win.
  for (const [key, value] of Object.entries(parseEnv(readFileSync(envFile, 'utf8')))) {
    process.env[key] = value;
  }
}

/**
 * The same database, but statements matching `failOn` throw instead of
 * running - a deterministic failure in the middle of the transaction.
 */
function failingOn(inner: MendixDb, failOn: RegExp): MendixDb {
  const wrap = (db: MendixDb): MendixDb => ({
    dialect: db.dialect,
    database: db.database,
    query: (sql, params) => db.query(sql, params),
    execute: (sql, params) => {
      if (failOn.test(sql)) throw new Error('forced failure');
      return db.execute(sql, params);
    },
    transaction: (work) => db.transaction((tx) => work(wrap(tx))),
    close: () => db.close(),
  });
  return wrap(inner);
}

describe.skipIf(envFile === undefined)('staging (integration)', () => {
  const db = new MssqlMendixDb({
    dialect: 'sqlserver',
    host: process.env.host!,
    port: Number(process.env.port ?? 1433),
    // The Mendix test database is the connection's default; staging is its
    // own database on the same instance.
    database: 'insertmendix_staging',
    user: process.env.username!,
    password: process.env.password!,
  });

  afterAll(async () => {
    await db.execute('IF OBJECT_ID(N\'staging_InsertmendixProbe\', N\'U\') IS NOT NULL DROP TABLE [staging_InsertmendixProbe]');
    await db.execute('IF OBJECT_ID(N\'staging_InsertmendixRollbackProbe\', N\'U\') IS NOT NULL DROP TABLE [staging_InsertmendixRollbackProbe]');
    await db.close();
  });

  it('creates the staging table, inserts the rows and reads them back', async () => {
    const result = await stageRows(db, 'InsertmendixProbe', [
      { Name: 'Ann', Age: '42' },
      { Name: 'Bob', Age: '' },
    ]);

    expect(result).toEqual({ table: 'staging_InsertmendixProbe', rows: 2 });
    expect(await readStagingColumns(db, result.table)).toEqual(['Name', 'Age']);

    const rows = await db.query<{ Name: string; Age: string | null }>(
      'SELECT [Name], [Age] FROM [staging_InsertmendixProbe] ORDER BY [Name]',
    );
    expect(rows).toEqual([
      { Name: 'Ann', Age: '42' },
      { Name: 'Bob', Age: null },
    ]);
  });

  it('replaces the table when the same entity is staged again', async () => {
    await stageRows(db, 'InsertmendixProbe', [{ Email: 'x@example.com' }]);

    expect(await readStagingColumns(db, 'staging_InsertmendixProbe')).toEqual(['Email']);
  });

  it('rolls the created staging table back when an insert fails', async () => {
    const table = 'staging_InsertmendixRollbackProbe';
    // The same database, but the row insert throws: the DDL must roll back too.
    const failing = failingOn(db, /^INSERT INTO/);

    await expect(
      stageRows(failing, 'InsertmendixRollbackProbe', [{ Name: 'Ann' }]),
    ).rejects.toThrow('forced failure');

    const rows = await db.query<{ n: number }>(
      'SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME = @p1',
      [table],
    );
    expect(Number(rows[0]?.n)).toBe(0);
  });
});

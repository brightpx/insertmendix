import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import type { MendixDb } from '../db/MendixDb';
import { MssqlMendixDb } from '../db/MssqlMendixDb';
import { directInsert, previewInsert } from './directInsert';

/**
 * Opt-in integration test of the insert path against a real Mendix SQL Server
 * database.
 *
 * The connection lives in the git-ignored `.env` at the repository root;
 * without it the suite skips cleanly. Nothing is left behind: the preview only
 * reads, and the insert test forces a failure before the sequence update so
 * the whole transaction rolls back - the inserted row and the sequence
 * advance must both be gone afterwards. Credentials are never printed.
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

/** The entity's next free object sequence, read straight from the metadata. */
async function objectSequence(db: MendixDb, entity: string): Promise<bigint> {
  const rows = await db.query<{ object_sequence: string }>(
    `SELECT i.object_sequence
FROM mendixsystem$entityidentifier i
JOIN mendixsystem$entity e ON i.id = e.id
WHERE e.entity_name = @p1`,
    [entity],
  );
  const value = rows[0]?.object_sequence;
  if (value === undefined) throw new Error(`No identifier row for ${entity}`);
  return BigInt(value);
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

describe.skipIf(envFile === undefined)('directInsert (integration)', () => {
  const db = new MssqlMendixDb({
    dialect: 'sqlserver',
    host: process.env.host!,
    port: Number(process.env.port ?? 1433),
    database: process.env.database!,
    user: process.env.username!,
    password: process.env.password!,
  });

  afterAll(() => db.close());

  it('previews an insert into a real entity without writing', async () => {
    const plan = await previewInsert(db, 'System.User', [{ Name: 'insertmendix-preview' }]);

    expect(plan.ids).toHaveLength(1);
    expect(plan.statements[0]?.sql).toContain('INSERT INTO');
    expect(plan.sequenceUpdates).toHaveLength(1);
  });

  it('rolls back the inserted row and the sequence advance on failure', async () => {
    const before = await objectSequence(db, 'System.User');
    const name = `insertmendix-rollback-${Date.now()}`;
    // system$owner / system$changedby reference an existing user.
    const users = await db.query<{ id: string }>('SELECT TOP 1 id FROM [system$user]');
    const systemUserId = BigInt(users[0]!.id);

    await expect(
      directInsert(
        failingOn(db, /UPDATE mendixsystem\$entityidentifier/),
        'System.User',
        [{ Name: name }],
        systemUserId,
      ),
    ).rejects.toThrow('forced failure');

    // The sequence update was attempted after the row insert, so a surviving
    // row or a moved sequence would mean the transaction did not roll back.
    expect(await objectSequence(db, 'System.User')).toBe(before);
    const rows = await db.query<{ n: number }>(
      'SELECT COUNT(*) AS n FROM [system$user] WHERE name = @p1',
      [name],
    );
    expect(Number(rows[0]?.n)).toBe(0);
  });
});

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { entityDetail, listEntities } from '../metadata/metadata';
import { MssqlMendixDb } from './MssqlMendixDb';

/**
 * Opt-in integration test against a real Mendix SQL Server database.
 *
 * The connection lives in the git-ignored `.env` at the repository root;
 * without it the suite skips cleanly. It is strictly read-only: it only runs
 * SELECTs through the metadata reader and never writes to the database.
 * Credentials are never printed - not by this file and not by the driver
 * wrappers it uses.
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

describe.skipIf(!process.env.host || !process.env.username)('MssqlMendixDb (integration)', () => {
  const db = new MssqlMendixDb({
    dialect: 'sqlserver',
    host: process.env.host!,
    port: Number(process.env.port ?? 1433),
    database: process.env.database!,
    user: process.env.username!,
    password: process.env.password!,
  });

  afterAll(() => db.close());

  it('lists entities', async () => {
    const entities = await listEntities(db);
    expect(entities.length).toBeGreaterThan(0);
    expect(entities.some((entity) => entity.entityName === 'System.User')).toBe(true);
  });

  it('reads one entity detail', async () => {
    const detail = await entityDetail(db, 'System.User');
    expect(detail.attributes.length).toBeGreaterThan(0);
    expect(typeof detail.shortId).toBe('bigint');
    expect(typeof detail.objectSequence).toBe('bigint');
    expect(detail.shortId).toBeGreaterThanOrEqual(0n);
    expect(detail.objectSequence).toBeGreaterThanOrEqual(0n);
  });
});

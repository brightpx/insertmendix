import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import type { MendixDb } from '../db/MendixDb';
import { MssqlMendixDb } from '../db/MssqlMendixDb';
import { decodeId, encodeId } from '../ids/mendixId';
import { patchTable, previewPatch } from './patchTable';

/**
 * Opt-in integration test of the patch path against a real Mendix SQL Server
 * database.
 *
 * The connection lives in the git-ignored `.env` at the repository root;
 * without it the suite skips cleanly. The preview test only reads. The
 * rollback test works on a scratch table it creates and drops again, with the
 * Mendix metadata overlaid in memory - the real metadata is never touched,
 * and the forced failure at the sequence update must roll the row updates
 * back. Credentials are never printed.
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

/** The metadata a patch reads, answered from memory instead of the real tables. */
interface OverlayMetadata {
  entity: { id: string; entity_name: string; table_name: string; superentity_id: null };
  identifier: { id: string; short_id: string; object_sequence: string };
  /** Rows of `mendixsystem$association` for the entity; none by default. */
  associations?: unknown[];
}

/**
 * The real database with the patch's metadata reads overlaid, so a scratch
 * table can stand in for an entity - and an optional forced failure at a
 * statement, to prove the transaction rolls back.
 */
function metadataOverlay(
  inner: MendixDb,
  metadata: OverlayMetadata,
  failOn?: RegExp,
): MendixDb {
  const wrap = (db: MendixDb): MendixDb => ({
    dialect: db.dialect,
    database: db.database,
    query: <T>(sql: string, params?: unknown[]): Promise<T[]> => {
      if (/superentity_id = @p1/.test(sql)) {
        // The scratch entity has no specializations.
        return Promise.resolve([] as T[]);
      }
      if (/FROM mendixsystem\$entity\b/.test(sql)) {
        return Promise.resolve([metadata.entity] as T[]);
      }
      if (/FROM mendixsystem\$entityidentifier/.test(sql)) {
        return Promise.resolve([metadata.identifier] as T[]);
      }
      if (/FROM mendixsystem\$association/.test(sql)) {
        return Promise.resolve((metadata.associations ?? []) as T[]);
      }
      return db.query<T>(sql, params);
    },
    execute: (sql, params) => {
      if (failOn !== undefined && failOn.test(sql)) {
        throw new Error('forced failure');
      }
      return db.execute(sql, params);
    },
    transaction: (work) => db.transaction((tx) => work(wrap(tx))),
    close: () => db.close(),
  });
  return wrap(inner);
}

describe.skipIf(envFile === undefined)('patchTable (integration)', () => {
  const db = new MssqlMendixDb({
    dialect: 'sqlserver',
    host: process.env.host!,
    port: Number(process.env.port ?? 1433),
    database: process.env.database!,
    user: process.env.username!,
    password: process.env.password!,
  });

  afterAll(() => db.close());

  it('previews a real entity without writing', async () => {
    // System.Language is small and has no specializations, so it is patchable.
    const identifier = await db.query<{ short_id: number }>(
      `SELECT i.short_id
FROM mendixsystem$entityidentifier i
JOIN mendixsystem$entity e ON i.id = e.id
WHERE e.entity_name = @p1`,
      ['System.Language'],
    );
    const shortId = BigInt(identifier[0]!.short_id);

    const preview = await previewPatch(db, 'System.Language');

    expect(preview.checked).toBeGreaterThan(0);
    // Whatever the data holds, every proposed id is a valid id for the entity.
    for (const row of preview.invalid) {
      expect(row.newId).not.toBeNull();
      expect(decodeId(row.newId!).shortId).toBe(shortId);
      expect(row.problems.length).toBeGreaterThan(0);
    }
  });

  it('refuses a base entity that has specializations', async () => {
    // System.User is the base of OrgUnit.User: its references span both.
    await expect(previewPatch(db, 'System.User')).rejects.toThrow(/specialization/i);
  });

  it('rolls back the row and reference updates when the sequence update fails', async () => {
    const scratch = 'insertmendix_patchtest';
    const junction = 'insertmendix_patchtest_junction';
    const good = encodeId(9501n, 1n, 0n);
    const bad = encodeId(9502n, 2n, 0n);
    const other = encodeId(9600n, 7n, 3n);

    await db.execute(`IF OBJECT_ID('[${junction}]') IS NOT NULL DROP TABLE [${junction}]`);
    await db.execute(`IF OBJECT_ID('[${scratch}]') IS NOT NULL DROP TABLE [${scratch}]`);
    await db.execute(`CREATE TABLE [${scratch}] ([id] bigint NOT NULL, [name] nvarchar(50))`);
    await db.execute(
      `CREATE TABLE [${junction}] ([id] bigint NOT NULL, [scratchid] bigint, [otherid] bigint)`,
    );
    try {
      await db.execute(
        `INSERT INTO [${scratch}] ([id], [name]) VALUES (@p1, @p2), (@p3, @p4)`,
        [good.toString(), 'good', bad.toString(), 'bad'],
      );
      await db.execute(
        `INSERT INTO [${junction}] ([id], [scratchid], [otherid]) VALUES (@p1, @p2, @p3)`,
        [encodeId(9700n, 1n, 0n).toString(), bad.toString(), other.toString()],
      );

      const overlay = metadataOverlay(
        db,
        {
          entity: {
            id: 'scratch-entity',
            entity_name: 'InsertmendixPatchTest',
            table_name: scratch,
            superentity_id: null,
          },
          identifier: { id: 'scratch-entity', short_id: '9501', object_sequence: '3' },
          // A junction row whose parent column references the patched entity.
          associations: [
            {
              association_name: 'InsertmendixPatchTest_Other',
              table_name: junction,
              parent_entity_id: 'scratch-entity',
              child_entity_id: 'other-entity',
              parent_column_name: 'scratchid',
              child_column_name: 'otherid',
            },
          ],
        },
        /UPDATE mendixsystem\$entityidentifier SET object_sequence/,
      );

      await expect(patchTable(overlay, 'InsertmendixPatchTest', db.database)).rejects.toThrow(
        'forced failure',
      );

      // The row and junction updates ran inside the transaction (the failure
      // came later, at the sequence update), so surviving values would mean
      // the rollback failed.
      const rows = await db.query<{ id: string; name: string }>(
        `SELECT id, name FROM [${scratch}] ORDER BY name`,
      );
      expect(rows).toEqual([
        { id: bad.toString(), name: 'bad' },
        { id: good.toString(), name: 'good' },
      ]);
      const junctions = await db.query<{ scratchid: string }>(
        `SELECT scratchid FROM [${junction}]`,
      );
      expect(junctions).toEqual([{ scratchid: bad.toString() }]);
    } finally {
      await db.execute(`DROP TABLE [${junction}]`);
      await db.execute(`DROP TABLE [${scratch}]`);
    }
  });
});

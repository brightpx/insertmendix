import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ConnectionConfig } from '../db/MendixDb';
import { buildMxcliScript, IMPORT_BATCH_SIZE, mxcliDsn } from './mxcliScript';

const postgres: ConnectionConfig = {
  dialect: 'postgres',
  host: 'localhost',
  port: 5432,
  database: 'insertmendix_staging',
  user: 'mx',
  password: 's3cret',
};

const sqlserver: ConnectionConfig = {
  ...postgres,
  dialect: 'sqlserver',
  port: 1433,
  user: 'sa',
  password: 'P@ssw0rd!',
};

describe('mxcliDsn', () => {
  it('builds a postgres DSN', () => {
    expect(mxcliDsn(postgres)).toBe('postgres://mx:s3cret@localhost:5432/insertmendix_staging');
  });

  it('builds a sqlserver DSN with the database as a query parameter', () => {
    // go-mssqldb reads the database from `?database=`, not from a path.
    expect(mxcliDsn(sqlserver)).toBe(
      'sqlserver://sa:P%40ssw0rd!@localhost:1433?database=insertmendix_staging',
    );
  });

  it('percent-encodes the credentials', () => {
    expect(mxcliDsn({ ...postgres, user: 'a@b', password: 'p@ss:w/rd' })).toBe(
      'postgres://a%40b:p%40ss%3Aw%2Frd@localhost:5432/insertmendix_staging',
    );
  });
});

describe('buildMxcliScript', () => {
  it('builds the import MDL for PostgreSQL', () => {
    const mdl = buildMxcliScript({
      staging: postgres,
      table: 'staging_MyModule_Customer',
      columns: ['Name', 'Age'],
      mendixEntity: 'MyModule.Customer',
    });

    expect(mdl.split('\n')).toEqual([
      'mdl 1;',
      "sql connect postgres 'postgres://mx:s3cret@localhost:5432/insertmendix_staging' as source;",
      'import from source query \'SELECT "Name", "Age" FROM "staging_MyModule_Customer"\' into "MyModule"."Customer"',
      '  map ("Name" as "Name", "Age" as "Age")',
      `  batch ${IMPORT_BATCH_SIZE};`,
    ]);
  });

  it('uses the sqlserver driver and bracketed identifiers for SQL Server', () => {
    const mdl = buildMxcliScript({
      staging: sqlserver,
      table: 'staging_x',
      columns: ['Name', 'Active'],
      mendixEntity: 'Mod.Entity',
    });

    expect(mdl).toContain(
      "sql connect sqlserver 'sqlserver://sa:P%40ssw0rd!@localhost:1433?database=insertmendix_staging' as source;",
    );
    expect(mdl).toContain("query 'SELECT [Name], [Active] FROM [staging_x]'");
    expect(mdl).toContain('into "Mod"."Entity"');
  });

  it('doubles single quotes inside the MDL string literals', () => {
    const mdl = buildMxcliScript({
      staging: { ...postgres, password: "pa'ss" },
      table: 'staging_x',
      columns: ["O'Brien"],
      mendixEntity: 'Mod.Entity',
    });

    expect(mdl).toContain("postgres://mx:pa''ss@localhost:5432/insertmendix_staging");
    expect(mdl).toContain('"O\'\'Brien"');
  });

  it('refuses an empty column list', () => {
    expect(() =>
      buildMxcliScript({
        staging: postgres,
        table: 'staging_x',
        columns: [],
        mendixEntity: 'Mod.Entity',
      }),
    ).toThrow();
  });
});

/** mxcli is optional: the test below only runs where it is installed. */
const hasMxcli = spawnSync('mxcli', ['--version'], { windowsHide: true }).status === 0;

describe.skipIf(!hasMxcli)('generated MDL', () => {
  it('passes mxcli check', () => {
    const mdl = buildMxcliScript({
      staging: sqlserver,
      table: 'staging_Customer',
      columns: ['Name', 'Age'],
      mendixEntity: 'MyModule.Customer',
    });
    const file = join(tmpdir(), `insertmendix-mdltest-${randomUUID()}.mdl`);
    writeFileSync(file, mdl, 'utf8');
    try {
      const result = spawnSync('mxcli', ['check', '--no-project', file], {
        encoding: 'utf8',
        windowsHide: true,
      });
      expect(result.stdout).toContain('Syntax OK');
      expect(result.status).toBe(0);
    } finally {
      rmSync(file, { force: true });
    }
  });
});

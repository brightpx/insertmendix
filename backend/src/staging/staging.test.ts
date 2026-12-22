import { describe, expect, it } from 'vitest';
import { fakeMendixDb, type SqlPattern } from '../db/fakeMendixDb';
import {
  createStagingTableSql,
  readStagingColumns,
  stageRows,
  stagingColumns,
  stagingTableName,
} from './staging';

describe('stagingTableName', () => {
  it('prefixes the entity name', () => {
    expect(stagingTableName('Customer')).toBe('staging_Customer');
  });

  it('turns the module separator and other punctuation into underscores', () => {
    expect(stagingTableName('MyModule.Customer')).toBe('staging_MyModule_Customer');
    expect(stagingTableName('My Module.Customer-View')).toBe('staging_My_Module_Customer_View');
  });
});

describe('stagingColumns', () => {
  it('unions the row keys in first-seen order', () => {
    expect(stagingColumns([{ Name: 'Ann', Age: '42' }, { Email: 'x', Name: 'Bob' }])).toEqual([
      'Name',
      'Age',
      'Email',
    ]);
  });
});

describe('createStagingTableSql', () => {
  it('drops and creates the table with quoted text columns for PostgreSQL', () => {
    expect(createStagingTableSql('postgres', 'staging_Customer', ['Name', 'Age'])).toEqual([
      'DROP TABLE IF EXISTS "staging_Customer"',
      'CREATE TABLE "staging_Customer" ("Name" TEXT NULL, "Age" TEXT NULL)',
    ]);
  });

  it('drops and creates the table with quoted text columns for SQL Server', () => {
    expect(createStagingTableSql('sqlserver', 'staging_Customer', ['Name', 'Age'])).toEqual([
      "IF OBJECT_ID(N'staging_Customer', N'U') IS NOT NULL DROP TABLE [staging_Customer]",
      'CREATE TABLE [staging_Customer] ([Name] NVARCHAR(MAX) NULL, [Age] NVARCHAR(MAX) NULL)',
    ]);
  });

  it('escapes the dialect quote character in identifiers', () => {
    expect(createStagingTableSql('postgres', 't', ['we"ird'])[1]).toContain('"we""ird"');
    expect(createStagingTableSql('sqlserver', 't', ['we]ird'])[1]).toContain('[we]]ird]');
  });
});

/** A staging database fake that accepts the DDL and the inserts. */
function stagingFake(dialect: 'postgres' | 'sqlserver' = 'sqlserver') {
  return fakeMendixDb(
    new Map<SqlPattern, unknown[]>([
      [/^DROP TABLE|^IF OBJECT_ID/, []],
      [/^CREATE TABLE/, []],
      [/^INSERT INTO/, []],
    ]),
    dialect,
  );
}

describe('stageRows', () => {
  it('drops, recreates and inserts every row, with the values parameterized', async () => {
    const db = stagingFake();
    const result = await stageRows(db, 'MyModule.Customer', [
      { Name: 'Ann', Age: '42' },
      { Name: 'Bob', Age: '' },
    ]);

    expect(result).toEqual({ table: 'staging_MyModule_Customer', rows: 2 });

    const [drop, create, insert] = db.queries;
    expect(drop?.sql).toBe(
      "IF OBJECT_ID(N'staging_MyModule_Customer', N'U') IS NOT NULL DROP TABLE [staging_MyModule_Customer]",
    );
    expect(create?.sql).toBe(
      'CREATE TABLE [staging_MyModule_Customer] ([Name] NVARCHAR(MAX) NULL, [Age] NVARCHAR(MAX) NULL)',
    );
    expect(insert?.sql).toContain(
      'INSERT INTO [staging_MyModule_Customer] ([Name], [Age]) VALUES',
    );
    // An empty cell is "not set", exactly like the direct insert path.
    expect(insert?.params).toEqual(['Ann', '42', 'Bob', null]);
    // The values never reach the SQL text.
    expect(insert?.sql).not.toContain('Ann');
  });

  it('chunks the insert at the dialect limits', async () => {
    const db = stagingFake();
    const rows = Array.from({ length: 1001 }, (_, index) => ({
      Name: `row-${index}`,
      Age: String(index),
    }));

    await stageRows(db, 'Customer', rows);

    const inserts = db.queries.filter((query) => query.sql.startsWith('INSERT INTO'));
    expect(inserts).toHaveLength(2);
    expect(inserts[0]?.params).toHaveLength(2000);
    expect(inserts[1]?.params).toHaveLength(2);
  });

  it('refuses an empty row set', async () => {
    const db = stagingFake();
    await expect(stageRows(db, 'Customer', [])).rejects.toThrow();
  });

  it('rolls the created table back when an insert fails', async () => {
    const db = fakeMendixDb(
      new Map<SqlPattern, unknown[]>([
        [/^DROP TABLE|^IF OBJECT_ID/, []],
        [/^CREATE TABLE/, []],
        [/^INSERT INTO/, []],
      ]),
      'sqlserver',
      { failOn: /^INSERT INTO/ },
    );

    await expect(stageRows(db, 'Customer', [{ Name: 'Ann' }])).rejects.toThrow();

    // The DDL ran, but inside the transaction that rolled back - nothing of it
    // survives, so no half-populated staging table is left to import.
    expect(db.queries.some((query) => query.sql.startsWith('CREATE TABLE'))).toBe(true);
    expect(db.transactionLog).toEqual(['begin', 'rollback']);
    expect(db.committedQueries).toEqual([]);
  });
});

describe('readStagingColumns', () => {
  it('reads the table columns in table order, by name', async () => {
    const db = fakeMendixDb(
      new Map<SqlPattern, unknown[]>([
        [/FROM information_schema\.columns/, [{ column_name: 'Name' }, { column_name: 'Age' }]],
      ]),
    );

    expect(await readStagingColumns(db, 'staging_Customer')).toEqual(['Name', 'Age']);
    const [query] = db.queries;
    expect(query?.sql).toContain('ORDER BY ordinal_position');
    expect(query?.params).toEqual(['staging_Customer']);
  });
});

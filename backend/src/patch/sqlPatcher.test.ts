import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { fakeMendixDb, type FakeMendixDb, type SqlPattern } from '../db/fakeMendixDb';
import { encodeId } from '../ids/mendixId';
import { patchSql } from './sqlPatcher';

const header = { 'x-session-id': 'session-1' };

const connection = {
  dialect: 'sqlserver',
  host: 'localhost',
  port: 1433,
  database: 'mendix',
  user: 'mx',
  password: 'secret',
};

interface EntityShape {
  id: string;
  entity_name: string;
  table_name: string;
  superentity_id: string | null;
  /** In the real database these two live in mendixsystem$entityidentifier. */
  short_id: string;
  object_sequence: string;
}

const parent: EntityShape = {
  id: 'parent-guid',
  entity_name: 'MyModule.Parent',
  table_name: 'parent',
  superentity_id: null,
  short_id: '95',
  object_sequence: '10',
};

const child: EntityShape = {
  id: 'child-guid',
  entity_name: 'MyModule.Child',
  table_name: 'child',
  superentity_id: null,
  short_id: '96',
  object_sequence: '20',
};

interface SqlFakeOptions {
  database?: string;
  failOn?: SqlPattern;
  entities?: EntityShape[];
  associations?: unknown[];
  /** What INFORMATION_SCHEMA reports for the system account columns. */
  systemColumns?: unknown[];
  /** The rows each entity table already holds (each `{ id: <decimal string> }`). */
  tableRows?: Record<string, unknown[]>;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A fake Mendix database with two entities (Parent, Child), their id sources
 * and the given associations. Every entity table's existing rows default to
 * none.
 */
function sqlFake(options: SqlFakeOptions = {}): FakeMendixDb {
  const entities = options.entities ?? [parent, child];
  const responses = new Map<SqlPattern, unknown[]>([
    // The metadata read joins the entity to its identifier: one row per entity.
    [/FROM mendixsystem\$entity\b/, entities],
    [/FROM mendixsystem\$association/, options.associations ?? []],
    [/FROM information_schema\.columns/i, options.systemColumns ?? []],
  ]);
  for (const entity of entities) {
    responses.set(
      new RegExp(`FROM \\[${escapeRegExp(entity.table_name)}\\]$`),
      options.tableRows?.[entity.table_name] ?? [],
    );
  }
  // Statements the run endpoint executes: the file's own inserts and the
  // appended sequence updates. Rows are irrelevant, only success matters.
  responses.set(/INSERT INTO/, []);
  responses.set(/UPDATE mendixsystem\$entityidentifier/, []);
  return fakeMendixDb(responses, 'sqlserver', {
    database: options.database,
    failOn: options.failOn,
  });
}

describe('patchSql', () => {
  it('rewrites a parent id and the child reference to the same value', async () => {
    const db = sqlFake({
      associations: [
        {
          association_name: 'Child_Parent',
          table_name: 'child',
          parent_entity_id: 'child-guid',
          child_entity_id: 'parent-guid',
          parent_column_name: 'id',
          child_column_name: 'parent_id',
          storage_format: 1,
        },
      ],
    });
    const childId = encodeId(96n, 5n, 1n);
    const sql = [
      "INSERT INTO [parent] ([id], [name]) VALUES (333, 'Parent, with (odd) O''Brien text');",
      `INSERT INTO [child] ([id], [parent_id]) VALUES (${childId}, 333);`,
    ].join('\n');

    const result = await patchSql(db, sql, { random: () => 1n });

    const newId = encodeId(95n, 10n, 1n);
    expect(result.mapping).toEqual([
      { entity: 'MyModule.Parent', oldId: '333', newId: newId.toString() },
    ]);
    expect(result.unparsed).toBe(0);
    expect(result.patchedSql).toContain(`VALUES (${newId}, 'Parent, with (odd) O''Brien text')`);
    expect(result.patchedSql).toContain(`VALUES (${childId}, ${newId})`);
  });

  it('parses N-prefixed strings, decimals and hex literals', async () => {
    const db = sqlFake();
    const sql =
      "INSERT INTO [parent] ([id], [name], [price], [flags]) VALUES (333, N'Parent, with (odd) O''Brien', 1.5, 0x1F);";

    const result = await patchSql(db, sql, { random: () => 1n });

    const newId = encodeId(95n, 10n, 1n);
    expect(result.mapping).toEqual([
      { entity: 'MyModule.Parent', oldId: '333', newId: newId.toString() },
    ]);
    // A national string, a decimal and a hex literal are all values, not reasons
    // to give up on the statement.
    expect(result.unparsed).toBe(0);
    // The N prefix, the escaped quote and the opaque literals are preserved exactly.
    expect(result.patchedSql).toContain(
      `VALUES (${newId}, N'Parent, with (odd) O''Brien', 1.5, 0x1F)`,
    );
  });

  it('rewrites a junction table reference', async () => {
    const db = sqlFake({
      associations: [
        {
          association_name: 'Parent_Child',
          table_name: 'parent_child',
          parent_entity_id: 'parent-guid',
          child_entity_id: 'child-guid',
          parent_column_name: 'parent_id',
          child_column_name: 'child_id',
          storage_format: 2,
        },
      ],
    });
    const childId = encodeId(96n, 7n, 2n);
    const sql = [
      'INSERT INTO [parent] ([id]) VALUES (333);',
      `INSERT INTO [parent_child] ([parent_id], [child_id]) VALUES (333, ${childId});`,
    ].join('\n');

    const result = await patchSql(db, sql, { random: () => 1n });

    const newId = encodeId(95n, 10n, 1n);
    // The junction row has no id of its own: only its reference is rewritten.
    expect(result.patchedSql).toContain(`VALUES (${newId}, ${childId})`);
  });

  it('rewrites a system reference to a moved account id', async () => {
    const user: EntityShape = {
      id: 'user-guid',
      entity_name: 'System.User',
      table_name: 'system$user',
      superentity_id: null,
      short_id: '4',
      object_sequence: '10',
    };
    const db = sqlFake({
      entities: [user],
      systemColumns: [{ table_name: 'mendixsystem$property', column_name: 'account_id' }],
    });
    const sql = [
      'INSERT INTO [system$user] ([id]) VALUES (333);',
      'INSERT INTO [mendixsystem$property] ([id], [account_id]) VALUES (999, 333);',
    ].join('\n');

    const result = await patchSql(db, sql, { random: () => 1n });

    const newId = encodeId(4n, 10n, 1n);
    // account_id is a system foreign key to System.User, discovered from
    // INFORMATION_SCHEMA because no association row describes it.
    expect(result.patchedSql).toContain(`VALUES (999, ${newId})`);
  });

  it('keeps a valid id', async () => {
    const db = sqlFake();
    const id = encodeId(95n, 5n, 1n);
    const sql = `INSERT INTO [parent] ([id], [name]) VALUES (${id}, 'Ada');`;

    const result = await patchSql(db, sql, { random: () => 1n });

    expect(result.mapping).toEqual([]);
    // The registered sequence (10) is above the file's (5): nothing to rewrite.
    expect(result.patchedSql).toBe(sql);
    expect(result.unparsed).toBe(0);
  });

  it('separates duplicate ids within the file', async () => {
    const db = sqlFake();
    const id = encodeId(95n, 5n, 1n);
    const sql = [
      `INSERT INTO [parent] ([id]) VALUES (${id});`,
      `INSERT INTO [parent] ([id]) VALUES (${id});`,
    ].join('\n');

    const result = await patchSql(db, sql, { random: () => 1n });

    const fresh = encodeId(95n, 10n, 1n);
    expect(result.mapping).toEqual([
      { entity: 'MyModule.Parent', oldId: id.toString(), newId: fresh.toString() },
    ]);
    // The first occurrence keeps the id; the duplicate moves to a fresh one.
    expect(result.patchedSql).toContain(`VALUES (${id})`);
    expect(result.patchedSql).toContain(`VALUES (${fresh})`);
  });

  it('rewrites placeholder ids when VALUES use expressions and variables', async () => {
    const db = sqlFake();
    const sql = [
      'DECLARE @base INT = 5;',
      "INSERT INTO [parent] ([id], [name], [code]) VALUES " +
        "(0, N'Ada', (RIGHT(REPLICATE('0', 3) + CAST(@base + 1 AS VARCHAR(5)), 3))), " +
        "(0, N'Bob', (RIGHT(REPLICATE('0', 3) + CAST(@base + 2 AS VARCHAR(5)), 3)));",
    ].join('\n');

    const result = await patchSql(db, sql, { random: () => 1n });

    const first = encodeId(95n, 10n, 1n);
    const second = encodeId(95n, 11n, 1n);
    // The DECLARE passes through; the INSERT with expressions is understood.
    expect(result.unparsed).toBe(1);
    expect(result.mapping).toEqual([
      { entity: 'MyModule.Parent', oldId: '0', newId: first.toString() },
      { entity: 'MyModule.Parent', oldId: '0', newId: second.toString() },
    ]);
    expect(result.patchedSql).toContain('DECLARE @base INT = 5');
    expect(result.patchedSql).toContain(
      `(${first}, N'Ada', (RIGHT(REPLICATE('0', 3) + CAST(@base + 1 AS VARCHAR(5)), 3)))`,
    );
    expect(result.patchedSql).toContain(
      `(${second}, N'Bob', (RIGHT(REPLICATE('0', 3) + CAST(@base + 2 AS VARCHAR(5)), 3)))`,
    );
    // Two ids allocated from sequence 10 -> next sequence is 12.
    expect(result.patchedSql).toContain('object_sequence = 12');
  })

  it('passes unparsed statements through unchanged', async () => {
    const db = sqlFake();
    const untouched = [
      "UPDATE [parent] SET [name] = 'x' WHERE [id] = 1;",
      'INSERT INTO [unknown_table] ([a]) VALUES (1);',
      'CREATE TABLE [scratch] ([id] BIGINT);',
    ];
    const sql = [
      ...untouched,
      `INSERT INTO [parent] ([id]) VALUES (${encodeId(95n, 5n, 1n)});`,
    ].join('\n');

    const result = await patchSql(db, sql, { random: () => 1n });

    expect(result.unparsed).toBe(3);
    for (const statement of untouched) {
      expect(result.patchedSql).toContain(statement);
    }
  });

  it('appends the sequence update for every touched entity', async () => {
    const db = sqlFake();
    const sql = [
      'INSERT INTO [parent] ([id]) VALUES (333);',
      `INSERT INTO [child] ([id]) VALUES (${encodeId(97n, 1n, 1n)});`,
    ].join('\n');

    const result = await patchSql(db, sql, { random: () => 1n });

    expect(result.patchedSql).toContain(
      "UPDATE mendixsystem$entityidentifier SET object_sequence = 11 WHERE id = 'parent-guid'",
    );
    expect(result.patchedSql).toContain(
      "UPDATE mendixsystem$entityidentifier SET object_sequence = 21 WHERE id = 'child-guid'",
    );
  });
});

describe('SQL patch API', () => {
  /** An app already connected to a Mendix database. */
  async function connectedApp(options: SqlFakeOptions = {}) {
    const db = sqlFake({ database: 'mendix', ...options });
    const app = createApp({ connect: async () => db });
    const res = await request(app).post('/api/connect').set(header).send(connection);
    expect(res.status).toBe(200);
    return { app, db };
  }

  it('never writes to the database in the preview endpoint', async () => {
    const { app, db } = await connectedApp();

    const res = await request(app)
      .post('/api/sql/patch')
      .set(header)
      .send({ sql: 'INSERT INTO [parent] ([id]) VALUES (333);' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      patchedSql: expect.stringContaining('UPDATE mendixsystem$entityidentifier'),
      mapping: [
        { entity: 'MyModule.Parent', oldId: '333', newId: expect.stringMatching(/^\d+$/) },
      ],
      unparsed: 0,
    });
    // Only SELECTs ever reached the database, and no transaction was opened.
    expect(db.queries.every((query) => /^\s*SELECT/i.test(query.sql))).toBe(true);
    expect(db.transactionLog).toEqual([]);
  });

  it('executes the patched statements as one batch so SQL Server variables keep scope', async () => {
    const { app, db } = await connectedApp();
    const sql = [
      'DECLARE @base INT = 5;',
      'INSERT INTO [parent] ([id], [name]) VALUES (333, CAST(@base AS VARCHAR(5)));',
    ].join('\n');

    const res = await request(app)
      .post('/api/sql/patch/run')
      .set(header)
      .send({ sql, confirmDatabaseName: 'mendix' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ executed: 3 });
    const executed = db.committedQueries.filter((query) => !/^\s*SELECT/i.test(query.sql));
    expect(executed).toHaveLength(1);
    expect(executed[0]!.sql).toContain('DECLARE @base INT = 5');
    expect(executed[0]!.sql).toContain('INSERT INTO [parent]');
    expect(executed[0]!.sql).toContain('UPDATE mendixsystem$entityidentifier');
  })

  it('executes in one transaction and rejects a wrong confirmation name', async () => {
    const { app, db } = await connectedApp();
    const sql = 'INSERT INTO [parent] ([id]) VALUES (333);';

    const wrong = await request(app)
      .post('/api/sql/patch/run')
      .set(header)
      .send({ sql, confirmDatabaseName: 'another_database' });

    expect(wrong.status).toBe(409);
    expect(db.transactionLog).toEqual([]);

    const res = await request(app)
      .post('/api/sql/patch/run')
      .set(header)
      .send({ sql, confirmDatabaseName: 'mendix' });

    expect(res.status).toBe(200);
    // The rewritten insert and the appended sequence update.
    expect(res.body).toEqual({ executed: 2 });
    expect(db.transactionLog).toEqual(['begin', 'commit']);
  });
});

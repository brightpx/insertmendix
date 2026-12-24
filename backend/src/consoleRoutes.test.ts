import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from './app';
import { capSelectRows, countSelectRows, pageSelectRows } from './api/consoleRoutes';
import { fakeMendixDb, type FakeMendixDb, type SqlPattern } from './db/fakeMendixDb';

const header = { 'x-session-id': 'session-1' };
const connection = {
  dialect: 'sqlserver',
  host: 'localhost',
  port: 1433,
  database: 'mendix',
  user: 'mx',
  password: 'secret',
};

function consoleFake(): FakeMendixDb {
  return fakeMendixDb(
    new Map<SqlPattern, unknown[]>([
      [/FROM mendixsystem\$entity\b/, [{ table_name: 'customer' }]],
      [
        /FROM INFORMATION_SCHEMA\.COLUMNS/,
        [
          { column_name: 'id', data_type: 'bigint', is_nullable: 'NO' },
          { column_name: 'name', data_type: 'nvarchar', is_nullable: 'YES' },
          { column_name: 'active', data_type: 'bit', is_nullable: 'YES' },
        ],
      ],
      [/FROM INFORMATION_SCHEMA\.TABLE_CONSTRAINTS/, [{ column_name: 'id' }]],
      [/^SELECT COUNT\(\*\) AS total FROM/, [{ total: '2' }]],
      [
        /^SELECT CAST\(/,
        [
          { id: '1', name: 'Ada', active: '1' },
          { id: '2', name: null, active: '0' },
        ],
      ],
      [/^SELECT id, name FROM/, [{ id: '1', name: 'Ada' }]],
      [/^UPDATE \[customer\]/, [{}]],
      [/^INSERT INTO \[customer\]/, [{}]],
      [/^DELETE FROM \[customer\]/, [{}]],
    ]),
    'sqlserver',
    { database: 'mendix' },
  );
}

async function connectedApp() {
  const db = consoleFake();
  const app = createApp({ connect: async () => db });
  const res = await request(app).post('/api/connect').set(header).send(connection);
  expect(res.status).toBe(200);
  return { app, db };
}

describe('capSelectRows', () => {
  it('injects TOP (1000) on SQL Server when no TOP is present', () => {
    expect(capSelectRows('SELECT * FROM cc$customer', 'sqlserver')).toBe(
      'SELECT TOP (1000) * FROM cc$customer',
    );
    expect(capSelectRows('select distinct name from t order by name', 'sqlserver')).toBe(
      'select distinct TOP (1000) name from t order by name',
    );
    expect(capSelectRows('SELECT TOP (5) * FROM t', 'sqlserver')).toBe(
      'SELECT TOP (5) * FROM t',
    );
  });

  it('appends LIMIT 1000 on PostgreSQL when no LIMIT is present', () => {
    expect(capSelectRows('SELECT * FROM t;', 'postgres')).toBe('SELECT * FROM t LIMIT 1000');
    expect(capSelectRows('SELECT * FROM t LIMIT 10', 'postgres')).toBe(
      'SELECT * FROM t LIMIT 10',
    );
  });
});

describe('pageSelectRows / countSelectRows', () => {
  it('pages SQL Server with OFFSET/FETCH, keeping ORDER BY and user TOP caps', () => {
    expect(pageSelectRows('SELECT * FROM cc$customer ORDER BY id DESC', 'sqlserver', 1000, 1000)).toEqual({
      sql: 'SELECT * FROM cc$customer ORDER BY id DESC OFFSET 1000 ROWS FETCH NEXT 1000 ROWS ONLY',
      limit: 1000,
    });
    expect(pageSelectRows('SELECT * FROM t', 'sqlserver', 0, 1000)).toEqual({
      sql: 'SELECT * FROM t ORDER BY (SELECT NULL) OFFSET 0 ROWS FETCH NEXT 1000 ROWS ONLY',
      limit: 1000,
    });
    expect(pageSelectRows('SELECT TOP (2500) * FROM t', 'sqlserver', 2000, 1000)).toEqual({
      sql: 'SELECT * FROM t ORDER BY (SELECT NULL) OFFSET 2000 ROWS FETCH NEXT 500 ROWS ONLY',
      limit: 500,
    });
    expect(pageSelectRows('SELECT TOP (10) PERCENT * FROM t', 'sqlserver', 0, 1000)).toBeNull();
  });

  it('pages PostgreSQL with LIMIT/OFFSET and counts the true total', () => {
    expect(pageSelectRows('SELECT * FROM t;', 'postgres', 1000, 1000)).toEqual({
      sql: 'SELECT * FROM t LIMIT 1000 OFFSET 1000',
      limit: 1000,
    });
    expect(pageSelectRows('SELECT * FROM t LIMIT 1500', 'postgres', 1000, 1000)).toEqual({
      sql: 'SELECT * FROM t LIMIT 500 OFFSET 1000',
      limit: 500,
    });
    expect(countSelectRows('SELECT * FROM cc$customer;')).toBe(
      'SELECT COUNT(*) AS __total FROM (SELECT * FROM cc$customer) AS __count_sub',
    );
    // SQL Server rejects ORDER BY inside a derived table, so it is dropped
    // for counting; an ORDER BY inside a subquery is left untouched.
    expect(countSelectRows('SELECT * FROM cc$customer ORDER BY id DESC', 'sqlserver')).toBe(
      'SELECT COUNT(*) AS __total FROM (SELECT * FROM cc$customer) AS __count_sub',
    );
    expect(
      countSelectRows('SELECT * FROM (SELECT * FROM t ORDER BY x) AS s', 'sqlserver'),
    ).toBe(
      'SELECT COUNT(*) AS __total FROM (SELECT * FROM (SELECT * FROM t ORDER BY x) AS s) AS __count_sub',
    );
  });
});

describe('console API', () => {
  it('reads table metadata and a filtered page of rows', async () => {
    const { app, db } = await connectedApp();

    const res = await request(app)
      .post('/api/console/rows')
      .set(header)
      .send({ entity: 'Customer', page: 1, pageSize: 25, search: 'Ada' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({
        entity: 'Customer',
        table: 'customer',
        primaryKeys: ['id'],
        page: 1,
        pageSize: 25,
        total: 2,
      }),
    );
    expect(res.body.columns.map((column: { name: string }) => column.name)).toEqual([
      'id',
      'name',
      'active',
    ]);
    expect(res.body.rows).toEqual([
      { id: '1', name: 'Ada', active: '1' },
      { id: '2', name: null, active: '0' },
    ]);
    const rowQuery = db.queries.find((query) => query.sql.startsWith('SELECT CAST('));
    expect(rowQuery?.params).toEqual(['%Ada%']);
  });

  it('updates, inserts and deletes rows with parameters', async () => {
    const { app, db } = await connectedApp();

    const updated = await request(app)
      .post('/api/console/row/update')
      .set(header)
      .send({ entity: 'Customer', key: { id: '1' }, changes: { Name: 'Ada2', Active: 'true' } });
    expect(updated.status).toBe(200);
    expect(updated.body).toEqual({ updated: 1 });
    const updateQuery = db.queries.find((query) => query.sql.startsWith('UPDATE [customer]'));
    expect(updateQuery?.sql).toBe(
      'UPDATE [customer] SET [name] = @p1, [active] = @p2 WHERE [id] = @p3',
    );
    expect(updateQuery?.params).toEqual(['Ada2', true, '1']);

    const inserted = await request(app)
      .post('/api/console/row/insert')
      .set(header)
      .send({ entity: 'Customer', values: { id: '9', Name: 'New' } });
    expect(inserted.status).toBe(200);
    expect(inserted.body).toEqual({ inserted: 1 });
    const insertQuery = db.queries.find((query) => query.sql.startsWith('INSERT INTO [customer]'));
    expect(insertQuery?.sql).toBe('INSERT INTO [customer] ([id], [name]) VALUES (@p1, @p2)');
    expect(insertQuery?.params).toEqual(['9', 'New']);

    const deleted = await request(app)
      .post('/api/console/row/delete')
      .set(header)
      .send({ entity: 'Customer', key: { id: '1' } });
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ deleted: 1 });
    const deleteQuery = db.queries.find((query) => query.sql.startsWith('DELETE FROM [customer]'));
    expect(deleteQuery?.sql).toBe('DELETE FROM [customer] WHERE [id] = @p1');
    expect(deleteQuery?.params).toEqual(['1']);
  });

  it('commits staged cell edits across rows in one transaction', async () => {
    const { app, db } = await connectedApp();

    const res = await request(app)
      .post('/api/console/commit')
      .set(header)
      .send({
        entity: 'Customer',
        updates: [
          { key: { id: '1' }, changes: { Name: 'Ada2', Active: 'true' } },
          { key: { id: '2' }, changes: { Name: 'Bob' } },
        ],
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ updated: 2, cells: 3 });
    expect(db.transactionLog).toEqual(['begin', 'commit']);
    const updates = db.queries.filter((query) => query.sql.startsWith('UPDATE [customer]'));
    expect(updates).toHaveLength(2);
    expect(updates[0]?.params).toEqual(['Ada2', true, '1']);
    expect(updates[1]?.params).toEqual(['Bob', '2']);
  });

  it('runs SELECT queries and writes without a confirmation name', async () => {
    const { app } = await connectedApp();

    const read = await request(app)
      .post('/api/console/query')
      .set(header)
      .send({ sql: 'SELECT id, name FROM [customer]' });
    expect(read.status).toBe(200);
    expect(read.body).toEqual(
      expect.objectContaining({
        kind: 'select',
        columns: ['id', 'name'],
        rows: [['1', 'Ada']],
        rowCount: 1,
        truncated: false,
      }),
    );

    const write = await request(app)
      .post('/api/console/query')
      .set(header)
      .send({ sql: 'UPDATE [customer] SET [name] = \'x\'' });
    expect(write.status).toBe(200);
    expect(write.body).toEqual(expect.objectContaining({ kind: 'write', affected: 1 }));
    expect(write.body).not.toHaveProperty('error');
  });

  it('returns PostgreSQL notices from DO blocks and SELECTs, formatted like psql', async () => {
    const notices = [
      { severity: 'NOTICE', message: 'short_id 776 -> table "administration$channel"' },
      { severity: 'WARNING', message: 'careful', detail: 'some detail', hint: 'try this' },
    ];
    const db = fakeMendixDb(
      new Map<SqlPattern, unknown[]>([
        [/FROM mendixsystem\$entity\b/, []],
        [/^DO \$\$/, []],
        [/^SELECT 1\b/, [{ one: '1' }]],
      ]),
      'postgres',
      { database: 'mendix', notices },
    );
    const app = createApp({ connect: async () => db });
    const connected = await request(app)
      .post('/api/connect')
      .set(header)
      .send({ ...connection, dialect: 'postgres', port: 5432 });
    expect(connected.status).toBe(200);

    const expected = [
      'NOTICE:  short_id 776 -> table "administration$channel"',
      'WARNING:  careful\nDETAIL:  some detail\nHINT:  try this',
    ];
    const write = await request(app)
      .post('/api/console/query')
      .set(header)
      .send({ sql: "DO $$ BEGIN RAISE NOTICE 'hi'; END $$;" });
    expect(write.status).toBe(200);
    expect(write.body).toEqual(
      expect.objectContaining({ kind: 'write', affected: 0, notices: expected }),
    );

    const select = await request(app)
      .post('/api/console/query')
      .set(header)
      .send({ sql: 'SELECT 1' });
    expect(select.status).toBe(200);
    expect(select.body).toEqual(
      expect.objectContaining({ kind: 'select', rowCount: 1, notices: expected }),
    );
  });

  it('reports the true total beyond one page and serves later pages by offset', async () => {
    const firstPage = Array.from({ length: 1000 }, (_, i) => ({ id: String(i + 1) }));
    const db = fakeMendixDb(
      new Map<SqlPattern, unknown[]>([
        [/FROM mendixsystem\$entity\b/, [{ table_name: 'customer' }]],
        [
          /FROM INFORMATION_SCHEMA\.COLUMNS/,
          [{ column_name: 'id', data_type: 'bigint', is_nullable: 'NO' }],
        ],
        [/FROM INFORMATION_SCHEMA\.TABLE_CONSTRAINTS/, [{ column_name: 'id' }]],
        [/^SELECT COUNT\(\*\) AS __total FROM/, [{ __total: '2500' }]],
        [/OFFSET 1000 ROWS FETCH NEXT 1000 ROWS ONLY/, [{ id: '1001' }]],
        [/OFFSET 0 ROWS FETCH NEXT 1000 ROWS ONLY/, firstPage],
      ]),
      'sqlserver',
      { database: 'mendix' },
    );
    const app = createApp({ connect: async () => db });
    const connected = await request(app).post('/api/connect').set(header).send(connection);
    expect(connected.status).toBe(200);

    const first = await request(app)
      .post('/api/console/query')
      .set(header)
      .send({ sql: 'SELECT id FROM [customer]' });
    expect(first.status).toBe(200);
    expect(first.body.rowCount).toBe(2500);
    expect(first.body.truncated).toBe(true);
    expect(first.body.rows).toHaveLength(1000);
    expect(first.body.rows[0]).toEqual(['1']);

    const second = await request(app)
      .post('/api/console/query')
      .set(header)
      .send({ sql: 'SELECT id FROM [customer]', offset: 1000 });
    expect(second.status).toBe(200);
    expect(second.body.rows).toEqual([['1001']]);
    const pageQuery = db.queries.at(-1)?.sql ?? '';
    expect(pageQuery).toContain('OFFSET 1000 ROWS FETCH NEXT 1000 ROWS ONLY');
  });

  it('prefixes Thai string literals with N for SQL Server (plain literals match nothing)', async () => {
    const { app, db } = await connectedApp();

    const thai = await request(app)
      .post('/api/console/query')
      .set(header)
      .send({ sql: "SELECT id, name FROM [customer] WHERE [name] = 'สมชาย'" });
    expect(thai.status).toBe(200);
    const thaiQuery = db.queries.find((query) => query.sql.includes('สมชาย'));
    expect(thaiQuery?.sql).toContain("N'สมชาย'");
    expect(thaiQuery?.sql).not.toContain("= 'สมชาย'");

    const already = await request(app)
      .post('/api/console/query')
      .set(header)
      .send({ sql: "SELECT id, name FROM [customer] WHERE [name] = N'สมชาย'" });
    expect(already.status).toBe(200);
    const alreadyQuery = db.queries.filter((query) => query.sql.includes('สมชาย')).at(-1);
    expect(alreadyQuery?.sql).toContain("N'สมชาย'");
    expect(alreadyQuery?.sql).not.toContain("NN'สมชาย'");

    const ascii = await request(app)
      .post('/api/console/query')
      .set(header)
      .send({ sql: "SELECT id, name FROM [customer] WHERE [name] = 'Ada'" });
    expect(ascii.status).toBe(200);
    const asciiQuery = db.queries.find((query) => query.sql.includes("'Ada'"));
    expect(asciiQuery?.sql).toContain("= 'Ada'");
    expect(asciiQuery?.sql).not.toContain("N'Ada'");
  });

  it('edits rows of a table without a primary key by whole-row match', async () => {
    const db = fakeMendixDb(
      new Map<SqlPattern, unknown[]>([
        [/FROM mendixsystem\$entity\b/, [{ table_name: 'log' }]],
        [
          /FROM INFORMATION_SCHEMA\.COLUMNS/,
          [
            { column_name: 'id', data_type: 'bigint', is_nullable: 'YES' },
            { column_name: 'name', data_type: 'nvarchar', is_nullable: 'YES' },
            { column_name: 'note', data_type: 'nvarchar', is_nullable: 'YES' },
          ],
        ],
        [/FROM INFORMATION_SCHEMA\.TABLE_CONSTRAINTS/, []],
        [/^UPDATE \[log\]/, [{}]],
      ]),
      'sqlserver',
      { database: 'mendix' },
    );
    const app = createApp({ connect: async () => db });
    const connected = await request(app).post('/api/connect').set(header).send(connection);
    expect(connected.status).toBe(200);

    const res = await request(app)
      .post('/api/console/commit')
      .set(header)
      .send({
        entity: 'LogLine',
        updates: [
          { key: { id: '1', name: 'Ada', note: null }, changes: { name: 'Ada2' } },
        ],
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ updated: 1, cells: 1 });
    const update = db.queries.find((query) => query.sql.startsWith('UPDATE [log]'));
    expect(update?.sql).toBe(
      'UPDATE [log] SET [name] = @p1 WHERE [id] = @p2 AND [name] = @p3 AND [note] IS NULL',
    );
    expect(update?.params).toEqual(['Ada2', '1', 'Ada']);
  });
});

import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { fakeMendixDb, type FakeMendixDb, type SqlPattern } from '../db/fakeMendixDb';
import { decodeId, encodeId } from '../ids/mendixId';
import { directInsert, InsertRequestError, previewInsert } from './directInsert';

const header = { 'x-session-id': 'session-1' };

const connection = {
  dialect: 'sqlserver',
  host: 'localhost',
  port: 1433,
  database: 'mendix',
  user: 'mx',
  password: 'secret',
};

/** Rows and columns a Customer entity has on SQL Server, as the metadata reports them. */
interface CustomerOptions {
  database?: string;
  failOn?: SqlPattern;
  attributes?: unknown[];
  associations?: unknown[];
  sequences?: unknown[];
  columns?: unknown[];
}

/** The physical columns of the Customer table in {@link customerFake}. */
const customerColumns = [
  { column_name: 'id', data_type: 'bigint' },
  { column_name: 'name', data_type: 'nvarchar' },
  { column_name: 'active', data_type: 'bit' },
  { column_name: 'createddate', data_type: 'datetime2' },
  { column_name: 'changeddate', data_type: 'datetime2' },
  { column_name: 'system$owner', data_type: 'bigint' },
  { column_name: 'system$changedby', data_type: 'bigint' },
  { column_name: 'mxobjectversion', data_type: 'int' },
];

/**
 * A fake Mendix database describing one Customer entity: metadata, the
 * physical table shape and the statements a direct insert runs.
 */
function customerFake(options: CustomerOptions = {}): FakeMendixDb {
  return fakeMendixDb(
    new Map<SqlPattern, unknown[]>([
      [
        /FROM mendixsystem\$entity\b/,
        [{ id: 'entity-guid', entity_name: 'Customer', table_name: 'customer', superentity_id: null }],
      ],
      [
        /FROM mendixsystem\$attribute/,
        options.attributes ?? [
          { attribute_name: 'Active', column_name: 'active', type: 10, length: 0, is_auto_number: false },
          { attribute_name: 'Name', column_name: 'name', type: 30, length: 100, is_auto_number: false },
        ],
      ],
      [
        /FROM mendixsystem\$entityidentifier/,
        [{ id: 'entity-guid', short_id: '95', object_sequence: '10' }],
      ],
      [
        /FROM information_schema\.columns/,
        options.columns ?? customerColumns,
      ],
      [/FROM mendixsystem\$association/, options.associations ?? []],
      [/FROM mendixsystem\$sequence/, options.sequences ?? []],
      [/INSERT INTO/, []],
      [/UPDATE mendixsystem\$entityidentifier/, []],
      [/UPDATE mendixsystem\$sequence/, []],
    ]),
    'sqlserver',
    { database: options.database, failOn: options.failOn },
  );
}

/** The single statement starting with `prefix`, or a clear failure when absent. */
function statement(db: FakeMendixDb, prefix: string) {
  const found = db.queries.find((query) => query.sql.startsWith(prefix));
  if (found === undefined) throw new Error(`No statement starting with "${prefix}"`);
  return found;
}

const fixedNow = new Date('2026-12-23T10:00:00Z');

describe('directInsert', () => {
  it('inserts N rows and advances the sequence by N', async () => {
    const db = customerFake();

    const result = await directInsert(db, 'Customer', [{ Name: 'Alice' }, { Name: 'Bob' }], 42n, {
      now: fixedNow,
      random: () => 1n,
    });

    expect(result).toEqual({
      inserted: 2,
      ids: [encodeId(95n, 10n, 1n), encodeId(95n, 11n, 1n)],
    });
    expect(result.ids.map((id) => decodeId(id).sequence)).toEqual([10n, 11n]);

    const insert = statement(db, 'INSERT INTO');
    expect(insert.sql).toContain('[customer]');
    expect(insert.params).toEqual(expect.arrayContaining(['Alice', 'Bob']));

    expect(statement(db, 'UPDATE mendixsystem$entityidentifier').params).toEqual([
      '12',
      'entity-guid',
    ]);
    expect(db.transactionLog).toEqual(['begin', 'commit']);
  });

  it('rolls back both the rows and the sequence on failure', async () => {
    const db = customerFake({ failOn: /UPDATE mendixsystem\$entityidentifier/ });

    await expect(
      directInsert(db, 'Customer', [{ Name: 'Alice' }], 42n, { now: fixedNow }),
    ).rejects.toThrow();

    expect(db.transactionLog).toEqual(['begin', 'rollback']);
    // Both statements were attempted, but neither survives the rollback.
    expect(db.queries.some((query) => query.sql.startsWith('INSERT INTO'))).toBe(true);
    expect(
      db.queries.some((query) => query.sql.startsWith('UPDATE mendixsystem$entityidentifier')),
    ).toBe(true);
    expect(db.committedQueries).toEqual([]);
  });

  it('refuses when the confirmation name differs', async () => {
    const db = customerFake({ database: 'mendix' });
    const app = createApp({ connect: async () => db });
    await request(app).post('/api/connect').set(header).send(connection);

    const res = await request(app).post('/api/insert').set(header).send({
      entity: 'Customer',
      rows: [{ Name: 'Alice' }],
      systemUserId: '42',
      confirmDatabaseName: 'another_database',
    });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: expect.any(String) });
    expect(db.queries.some((query) => query.sql.startsWith('INSERT INTO'))).toBe(false);
  });

  it('fills managed columns', async () => {
    const db = customerFake();

    await directInsert(db, 'Customer', [{ Name: 'Alice', Active: 'true' }], 42n, {
      now: fixedNow,
      random: () => 7n,
    });

    const insert = statement(db, 'INSERT INTO');
    for (const column of [
      '[createddate]',
      '[changeddate]',
      '[system$owner]',
      '[system$changedby]',
      '[mxobjectversion]',
    ]) {
      expect(insert.sql).toContain(column);
    }
    // After the id: active (true, stored as 1 on SQL Server), name, the two
    // insert-time dates, the system user id for owner and changed-by, and the
    // object version 1.
    expect(insert.params.slice(1)).toEqual([1, 'Alice', fixedNow, fixedNow, '42', '42', 1]);
  });

  it('writes a column-storage association into its foreign-key column', async () => {
    const db = customerFake({
      associations: [
        {
          association_name: 'Customer_Order',
          table_name: 'customer',
          parent_column_name: 'id',
          child_column_name: 'customer_order',
          storage_format: 1,
        },
      ],
      columns: [...customerColumns, { column_name: 'customer_order', data_type: 'bigint' }],
    });

    await directInsert(db, 'Customer', [{ Name: 'Alice', Customer_Order: '26740122787512798' }], 42n, {
      now: fixedNow,
      random: () => 1n,
    });

    const insert = statement(db, 'INSERT INTO');
    expect(insert.sql).toContain('[customer_order]');
    expect(insert.params).toContain('26740122787512798');
  });

  it('refuses a junction association value, which cannot be written with the row', async () => {
    const db = customerFake({
      associations: [
        {
          association_name: 'Order_Product',
          table_name: 'order_product',
          parent_column_name: 'order_id',
          child_column_name: 'product_id',
          storage_format: 2,
        },
      ],
    });

    await expect(
      directInsert(db, 'Customer', [{ Order_Product: '26740122787512798' }], 42n, { now: fixedNow }),
    ).rejects.toThrow(/junction/);
    expect(db.transactionLog).toEqual(['begin', 'rollback']);
    expect(db.queries.some((query) => query.sql.startsWith('INSERT INTO'))).toBe(false);
  });

  it('rejects a non-numeric association target id', async () => {
    const db = customerFake({
      associations: [
        {
          association_name: 'Customer_Order',
          table_name: 'customer',
          parent_column_name: 'id',
          child_column_name: 'customer_order',
          storage_format: 1,
        },
      ],
      columns: [...customerColumns, { column_name: 'customer_order', data_type: 'bigint' }],
    });

    await expect(
      directInsert(db, 'Customer', [{ Customer_Order: 'not-an-id' }], 42n, { now: fixedNow }),
    ).rejects.toThrow(/numeric target id/);
  });

  it('takes AutoNumber values from the sequence and advances it', async () => {
    const db = customerFake({
      attributes: [
        { attribute_name: 'Name', column_name: 'name', type: 30, length: 100, is_auto_number: false },
        { attribute_name: 'Number', column_name: 'number', type: 0, length: 0, is_auto_number: true },
      ],
      sequences: [
        { attribute_name: 'Number', attribute_id: 'number-guid', name: 'customer_number_mxseq', start_value: '1', current_value: '5' },
      ],
      columns: [
        { column_name: 'id', data_type: 'bigint' },
        { column_name: 'name', data_type: 'nvarchar' },
        { column_name: 'number', data_type: 'bigint' },
      ],
    });

    await directInsert(db, 'Customer', [{ Name: 'Alice' }, { Name: 'Bob' }], 42n, {
      now: fixedNow,
      random: () => 1n,
    });

    const insert = statement(db, 'INSERT INTO');
    expect(insert.params).toEqual(expect.arrayContaining(['6', '7']));
    expect(statement(db, 'UPDATE mendixsystem$sequence').params).toEqual(['7', 'number-guid']);
  });

  it('rejects a value for an unknown attribute', async () => {
    const db = customerFake();

    await expect(
      directInsert(db, 'Customer', [{ Nmae: 'typo' }], 42n, { now: fixedNow }),
    ).rejects.toThrow(InsertRequestError);
    // The plan is validated inside the transaction, so it is rolled back.
    expect(db.transactionLog).toEqual(['begin', 'rollback']);
    expect(db.queries.some((query) => query.sql.startsWith('INSERT INTO'))).toBe(false);
  });

  it('reports progress after each insert batch', async () => {
    const db = customerFake();
    const progress: [number, number][] = [];

    await directInsert(db, 'Customer', [{ Name: 'Alice' }, { Name: 'Bob' }, { Name: 'Cara' }], 42n, {
      now: fixedNow,
      random: () => 1n,
      onProgress: (processed, total) => progress.push([processed, total]),
    });

    expect(progress).toEqual([
      [0, 3],
      [3, 3],
    ]);
  });

  it('previews the SQL and a snapshot of the ids without writing', async () => {
    const db = customerFake();

    const plan = await previewInsert(db, 'Customer', [{ Name: 'Alice' }], 42n, {
      now: fixedNow,
      random: () => 3n,
    });

    expect(plan.ids).toEqual([encodeId(95n, 10n, 3n)]);
    expect(plan.statements[0]?.sql).toContain('INSERT INTO');
    expect(plan.sequenceUpdates[0]?.params).toEqual(['11', 'entity-guid']);
    expect(db.queries.some((query) => query.sql.startsWith('INSERT INTO'))).toBe(false);
    expect(db.queries.some((query) => query.sql.startsWith('UPDATE'))).toBe(false);
  });
});

describe('insert API', () => {
  /** An app already connected to a Customer database. */
  async function connectedApp(options: CustomerOptions = {}) {
    const db = customerFake({ database: 'mendix', ...options });
    const app = createApp({ connect: async () => db });
    const res = await request(app).post('/api/connect').set(header).send(connection);
    expect(res.status).toBe(200);
    return { app, db };
  }

  it('previews over HTTP', async () => {
    const { app } = await connectedApp();

    const res = await request(app)
      .post('/api/sql/preview')
      .set(header)
      .send({ entity: 'Customer', rows: [{ Name: 'Alice' }] });

    expect(res.status).toBe(200);
    expect(res.body.sql).toContain('INSERT INTO');
    expect(res.body.params).toBeInstanceOf(Array);
    expect(res.body.ids).toEqual([expect.stringMatching(/^\d+$/)]);
  });

  it('inserts when the confirmation matches and reports the written ids', async () => {
    const { app } = await connectedApp();

    const res = await request(app).post('/api/insert').set(header).send({
      entity: 'Customer',
      rows: [{ Name: 'Alice' }],
      systemUserId: '42',
      confirmDatabaseName: 'mendix',
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ inserted: 1, ids: [expect.stringMatching(/^\d+$/)] });
  });

  it('queues an insert and reports progress until it is done', async () => {
    const { app } = await connectedApp();

    const start = await request(app).post('/api/insert/queue').set(header).send({
      entity: 'Customer',
      rows: [{ Name: 'Alice' }, { Name: 'Bob' }],
      systemUserId: '42',
      confirmDatabaseName: 'mendix',
    });
    expect(start.status).toBe(202);
    expect(start.body).toEqual({ jobId: expect.any(String), totalRows: 2 });

    let job: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const poll = await request(app)
        .get(`/api/insert/queue/${start.body.jobId}`)
        .set(header);
      expect(poll.status).toBe(200);
      job = poll.body as Record<string, unknown>;
      if (job.status === 'done' || job.status === 'error') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(job).toEqual({
      id: start.body.jobId,
      status: 'done',
      totalRows: 2,
      processedRows: 2,
      inserted: 2,
      ids: [expect.stringMatching(/^\d+$/), expect.stringMatching(/^\d+$/)],
    });
  });

  it('rejects a queued insert with the wrong confirmation name', async () => {
    const { app } = await connectedApp();

    const res = await request(app).post('/api/insert/queue').set(header).send({
      entity: 'Customer',
      rows: [{ Name: 'Alice' }],
      systemUserId: '42',
      confirmDatabaseName: 'another_database',
    });

    expect(res.status).toBe(409);
  });

  it('requires a connected session', async () => {
    const app = createApp({ connect: async () => customerFake() });

    const res = await request(app)
      .post('/api/insert')
      .set(header)
      .send({ entity: 'Customer', rows: [{ Name: 'Alice' }], systemUserId: '42', confirmDatabaseName: 'test' });

    expect(res.status).toBe(409);
  });

  it('rejects a request without a usable system user id', async () => {
    const { app } = await connectedApp();

    const res = await request(app).post('/api/insert').set(header).send({
      entity: 'Customer',
      rows: [{ Name: 'Alice' }],
      systemUserId: 'not-a-number',
      confirmDatabaseName: 'mendix',
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: expect.stringMatching(/systemUserId/) });
  });
});

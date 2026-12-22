import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app';
import type { MendixDb } from '../db/MendixDb';
import { fakeMendixDb, type FakeMendixDb, type SqlPattern } from '../db/fakeMendixDb';
import { encodeId } from '../ids/mendixId';
import { patchTable, previewPatch } from './patchTable';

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
}

const customer: EntityShape = {
  id: 'entity-guid',
  entity_name: 'Customer',
  table_name: 'customer',
  superentity_id: null,
};

interface PatchFakeOptions {
  database?: string;
  failOn?: SqlPattern;
  entity?: EntityShape;
  shortId?: string;
  objectSequence?: string;
  /** The rows the entity table holds (each `{ id: <decimal string> }`). */
  tableRows?: unknown[];
  associations?: unknown[];
  /** What INFORMATION_SCHEMA reports for the system account columns. */
  systemColumns?: unknown[];
  /** Entities specializing the patched one (the base-with-children guard). */
  specializations?: unknown[];
}

/**
 * A fake Mendix database describing one entity: its metadata, id source,
 * associations and the rows its table holds.
 */
function patchFake(options: PatchFakeOptions = {}): FakeMendixDb {
  const entity = options.entity ?? customer;
  const table = entity.table_name;
  const tablePattern = new RegExp(`FROM \\[${table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]$`);
  return fakeMendixDb(
    new Map<SqlPattern, unknown[]>([
      // More specific than the entity lookup below, so it must come first.
      [/superentity_id = @p1/, options.specializations ?? []],
      [/FROM mendixsystem\$entity\b/, [entity]],
      [
        /FROM mendixsystem\$entityidentifier/,
        [
          {
            id: entity.id,
            short_id: options.shortId ?? '95',
            object_sequence: options.objectSequence ?? '10',
          },
        ],
      ],
      [/FROM mendixsystem\$association/, options.associations ?? []],
      [/FROM information_schema\.columns/, options.systemColumns ?? []],
      [tablePattern, options.tableRows ?? []],
      [/UPDATE /, []],
    ]),
    'sqlserver',
    { database: options.database, failOn: options.failOn },
  );
}

/** Every statement the fake ran whose SQL matches `pattern`. */
function matching(db: FakeMendixDb, pattern: RegExp) {
  return db.queries.filter((query) => pattern.test(query.sql));
}

/**
 * The fake, but its row id update fails the way SQL Server does when a
 * foreign key still references the id.
 */
function failingForeignKey(inner: FakeMendixDb): MendixDb {
  const wrap = (db: MendixDb): MendixDb => ({
    dialect: db.dialect,
    database: db.database,
    query: <T>(sql: string, params?: unknown[]) => db.query<T>(sql, params),
    execute: (sql, params) => {
      if (/UPDATE TOP \(1\)/.test(sql)) {
        throw Object.assign(
          new Error('The UPDATE statement conflicted with the REFERENCE constraint "frn_x"'),
          { number: 547 },
        );
      }
      return db.execute(sql, params);
    },
    transaction: <T>(work: (tx: MendixDb) => Promise<T>) => db.transaction((tx) => work(wrap(tx))),
    close: () => db.close(),
  });
  return wrap(inner);
}

describe('patchTable', () => {
  it('flags wrong short ids, duplicates and undecodable ids', async () => {
    const valid = encodeId(95n, 5n, 1n);
    const wrong = encodeId(96n, 6n, 2n);
    const db = patchFake({
      tableRows: [
        { id: valid.toString() },
        { id: wrong.toString() },
        { id: valid.toString() },
        { id: 'garbage' },
      ],
    });

    const preview = await previewPatch(db, 'Customer', { random: () => 1n });

    expect(preview.checked).toBe(4);
    expect(preview.invalid).toEqual([
      { id: wrong.toString(), problems: ['wrong-short-id'], newId: encodeId(95n, 10n, 1n) },
      { id: valid.toString(), problems: ['duplicate'], newId: encodeId(95n, 11n, 1n) },
      // Not a number: the run refuses it, so no id is proposed.
      { id: 'garbage', problems: ['undecodable'], newId: null },
    ]);
    // The preview is read-only.
    expect(db.queries.some((query) => query.sql.startsWith('UPDATE'))).toBe(false);
  });

  it('treats an id stored as a negative bigint as the same unsigned id', async () => {
    // SQL Server's bigint is signed; a Mendix id with the top bit set reads back negative.
    const id = encodeId(40000n, 5n, 1n);
    const stored = id - (1n << 64n);
    const db = patchFake({ shortId: '40000', tableRows: [{ id: stored.toString() }] });

    const preview = await previewPatch(db, 'Customer');

    expect(preview.invalid).toEqual([]);
  });

  it('rewrites ids and every association reference', async () => {
    const oldId = encodeId(9n, 50n, 1n); // short id 9, not System.User's 4
    const newId = encodeId(4n, 100n, 3n);
    const db = patchFake({
      entity: {
        id: 'user-guid',
        entity_name: 'System.User',
        table_name: 'system$user',
        superentity_id: null,
      },
      shortId: '4',
      objectSequence: '100',
      tableRows: [{ id: oldId.toString() }],
      associations: [
        {
          // The association column on the parent's table stores child (User) ids.
          association_name: 'System.owner',
          table_name: 'customer',
          parent_entity_id: 'customer-guid',
          child_entity_id: 'user-guid',
          parent_column_name: 'id',
          child_column_name: 'system$owner',
          storage_format: 1,
        },
        {
          // A junction table stores both sides' ids.
          association_name: 'System.User_Language',
          table_name: 'system$user_language',
          parent_entity_id: 'user-guid',
          child_entity_id: 'language-guid',
          parent_column_name: 'system$userid',
          child_column_name: 'system$languageid',
          storage_format: 2,
        },
      ],
      systemColumns: [
        { table_name: 'mendixsystem$property', column_name: 'account_id' },
        { table_name: 'customer', column_name: 'owner_id' },
      ],
    });

    const result = await patchTable(db, 'System.User', 'test', { random: () => 3n });

    expect(result).toEqual({ patched: 1 });
    expect(db.transactionLog).toEqual(['begin', 'commit']);

    // The row's own id.
    const rowUpdate = matching(db, /UPDATE TOP \(1\) \[system\$user\] SET \[id\]/)[0];
    expect(rowUpdate?.params).toEqual([newId.toString(), oldId.toString()]);

    // The column-storage reference on the parent table.
    const ownerUpdate = matching(db, /UPDATE \[customer\] SET \[system\$owner\]/)[0];
    expect(ownerUpdate?.params).toEqual([newId.toString(), oldId.toString()]);

    // The junction table's parent column (the child column holds Language ids).
    const junctionUpdate = matching(db, /UPDATE \[system\$user_language\]/);
    expect(junctionUpdate).toHaveLength(1);
    expect(junctionUpdate[0]?.params).toEqual([newId.toString(), oldId.toString()]);

    // The system references: property.account_id and the owner_id column.
    expect(
      matching(db, /UPDATE \[mendixsystem\$property\] SET \[account_id\]/)[0]?.params,
    ).toEqual([newId.toString(), oldId.toString()]);
    expect(matching(db, /UPDATE \[customer\] SET \[owner_id\]/)[0]?.params).toEqual([
      newId.toString(),
      oldId.toString(),
    ]);
  });

  it('refuses to patch a base entity that has specializations', async () => {
    // A base's ids include its specializations' ids in references typed to the
    // base, which patching the base's own table would rewrite blindly.
    const db = patchFake({ specializations: [{ entity_name: 'VIPCustomer' }] });

    await expect(previewPatch(db, 'Customer')).rejects.toThrow(/VIPCustomer/);
    await expect(patchTable(db, 'Customer', 'test')).rejects.toThrow(/VIPCustomer/);

    expect(db.transactionLog).toEqual(['begin', 'rollback']);
  });

  it('rewrites references when every copy of a duplicated id moves', async () => {
    // Two rows share an id whose short id is wrong: both are flagged and both
    // move, so the references must follow the last one instead of dangling.
    const shared = encodeId(96n, 5n, 1n);
    const db = patchFake({
      tableRows: [{ id: shared.toString() }, { id: shared.toString() }],
      associations: [
        {
          association_name: 'Order_Customer',
          table_name: 'order',
          parent_entity_id: 'order-guid',
          child_entity_id: 'entity-guid',
          parent_column_name: 'id',
          child_column_name: 'customer_id',
          storage_format: 1,
        },
      ],
    });

    await patchTable(db, 'Customer', 'test', { random: () => 1n });

    expect(matching(db, /UPDATE TOP \(1\) \[customer\] SET \[id\]/)).toHaveLength(2);
    const referenceUpdates = matching(db, /UPDATE \[order\] SET \[customer_id\]/);
    expect(referenceUpdates).toHaveLength(1);
    // The second copy got sequence 11; the references end on it.
    expect(referenceUpdates[0]?.params).toEqual([
      encodeId(95n, 11n, 1n).toString(),
      shared.toString(),
    ]);
  });

  it('reports a foreign key conflict as a clear error and rolls back', async () => {
    const inner = patchFake({ tableRows: [{ id: encodeId(96n, 3n, 2n).toString() }] });

    await expect(patchTable(failingForeignKey(inner), 'Customer', 'test')).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/foreign key/i),
    });

    expect(inner.transactionLog).toEqual(['begin', 'rollback']);
  });

  it('advances the sequence above the patched ids', async () => {
    // The table already uses sequence 50 while the registered sequence is 10:
    // allocation must start above both, and the sequence ends above the new ids.
    const db = patchFake({
      tableRows: [
        { id: encodeId(95n, 50n, 1n).toString() },
        { id: encodeId(96n, 3n, 2n).toString() },
      ],
    });

    await patchTable(db, 'Customer', 'test', { random: () => 1n });

    const rowUpdate = matching(db, /UPDATE TOP \(1\) \[customer\] SET \[id\]/)[0];
    expect(rowUpdate?.params[0]).toBe(encodeId(95n, 51n, 1n).toString());
    const sequenceUpdate = matching(db, /UPDATE mendixsystem\$entityidentifier SET object_sequence/)[0];
    expect(sequenceUpdate?.params).toEqual(['52', 'entity-guid']);
  });

  it('leaves the sequence alone when there is nothing to patch', async () => {
    const db = patchFake({
      objectSequence: '100',
      tableRows: [{ id: encodeId(95n, 3n, 2n).toString() }],
    });

    await patchTable(db, 'Customer', 'test', { random: () => 1n });

    // A clean table is not written to at all.
    expect(matching(db, /UPDATE/)).toEqual([]);
  });

  it('rolls back everything when a later update fails', async () => {
    const db = patchFake({
      tableRows: [{ id: encodeId(96n, 3n, 2n).toString() }],
      failOn: /UPDATE mendixsystem\$entityidentifier SET object_sequence/,
    });

    await expect(patchTable(db, 'Customer', 'test')).rejects.toThrow();

    expect(db.transactionLog).toEqual(['begin', 'rollback']);
    // The row update was attempted, but nothing survives the rollback.
    expect(matching(db, /SET \[id\]/).length).toBeGreaterThan(0);
    expect(db.committedQueries).toEqual([]);
  });

  it('refuses to run over an id that is not a number', async () => {
    const db = patchFake({ tableRows: [{ id: 'garbage' }] });

    await expect(patchTable(db, 'Customer', 'test')).rejects.toThrow(/garbage/);

    expect(db.transactionLog).toEqual(['begin', 'rollback']);
    expect(matching(db, /SET \[id\]/)).toEqual([]);
  });

  it('refuses a wrong confirmation name', async () => {
    const db = patchFake({ database: 'mendix' });

    await expect(patchTable(db, 'Customer', 'another_database')).rejects.toMatchObject({
      status: 409,
    });
    // Refused before anything ran.
    expect(db.transactionLog).toEqual([]);
  });
});

describe('patch API', () => {
  /** An app already connected to a Customer database. */
  async function connectedApp(options: PatchFakeOptions = {}) {
    const db = patchFake({ database: 'mendix', ...options });
    const app = createApp({ connect: async () => db });
    const res = await request(app).post('/api/connect').set(header).send(connection);
    expect(res.status).toBe(200);
    return { app, db };
  }

  it('previews the invalid ids over HTTP without writing', async () => {
    const wrong = encodeId(96n, 6n, 2n);
    const { app, db } = await connectedApp({ tableRows: [{ id: wrong.toString() }] });

    const res = await request(app).post('/api/patch/preview').set(header).send({ entity: 'Customer' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      checked: 1,
      invalid: [{ id: wrong.toString(), problems: ['wrong-short-id'], newId: expect.stringMatching(/^\d+$/) }],
    });
    expect(db.queries.some((query) => query.sql.startsWith('UPDATE'))).toBe(false);
  });

  it('runs the patch when the confirmation matches', async () => {
    const { app } = await connectedApp({ tableRows: [{ id: encodeId(96n, 6n, 2n).toString() }] });

    const res = await request(app)
      .post('/api/patch/run')
      .set(header)
      .send({ entity: 'Customer', confirmDatabaseName: 'mendix' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ patched: 1 });
  });

  it('answers 409 for a wrong confirmation name', async () => {
    const { app } = await connectedApp();

    const res = await request(app)
      .post('/api/patch/run')
      .set(header)
      .send({ entity: 'Customer', confirmDatabaseName: 'another_database' });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: expect.any(String) });
  });

  it('requires a connected session', async () => {
    const app = createApp({ connect: async () => patchFake() });

    const res = await request(app).post('/api/patch/preview').set(header).send({ entity: 'Customer' });

    expect(res.status).toBe(409);
  });

  it('rejects a request without an entity', async () => {
    const { app } = await connectedApp();

    const res = await request(app).post('/api/patch/preview').set(header).send({});

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: expect.stringMatching(/entity/) });
  });
});

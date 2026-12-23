import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { fakeMendixDb, type FakeMendixDb, type SqlPattern } from '../db/fakeMendixDb';
import { bulkTemplate, previewBulkImport } from './sqlBulkImport';

const header = { 'x-session-id': 'session-1' };

const connection = {
  dialect: 'sqlserver',
  host: 'localhost',
  port: 1433,
  database: 'mendix',
  user: 'mx',
  password: 'secret',
};

function customerFake(): FakeMendixDb {
  return fakeMendixDb(
    new Map<SqlPattern, unknown[]>([
      [/FROM mendixsystem\$entity\b/, [{ table_name: 'customer' }]],
      [
        /FROM mendixsystem\$attribute/,
        [
          { attribute_name: 'Name', column_name: 'name', type: 30, length: 100, is_auto_number: false },
          { attribute_name: 'CreatedDate', column_name: 'createddate', type: 60, length: 0, is_auto_number: false },
          { attribute_name: 'AutoNum', column_name: 'autonum', type: 10, length: 0, is_auto_number: true },
          { attribute_name: 'Photo', column_name: 'photo', type: 40, length: 0, is_auto_number: false },
        ],
      ],
      [/FROM information_schema\.columns/, [
        { column_name: 'name', data_type: 'nvarchar' },
        { column_name: 'createddate', data_type: 'datetime2' },
        { column_name: 'autonum', data_type: 'int' },
        { column_name: 'photo', data_type: 'varbinary' },
        { column_name: 'parent_id', data_type: 'bigint' },
      ]],
      [
        /FROM mendixsystem\$association/,
        [
          {
            association_name: 'Child_Parent',
            table_name: 'customer',
            parent_column_name: 'id',
            child_column_name: 'parent_id',
            storage_format: 1,
            entity_table: 'customer',
          },
        ],
      ],
      [/FROM mendixsystem\$entityidentifier/, [{ short_id: '95', object_sequence: '10' }]],
      [/INSERT INTO/, []],
    ]),
    'sqlserver',
    { database: 'mendix' },
  );
}

describe('bulk preview table mismatch', () => {
  it('names the table and entity the file actually inserts into', async () => {
    const db = fakeMendixDb(
      new Map<SqlPattern, unknown[]>([
        [/WHERE entity_name = @p1/, [{ table_name: 'amlo$amlo101' }]],
        [
          /FROM mendixsystem\$entity\b/,
          [
            { entity_name: 'AMLO.AMLO101', table_name: 'amlo$amlo101', superentity_id: null },
            { entity_name: 'CC.Customer', table_name: 'cc$customer', superentity_id: null },
          ],
        ],
        [/FROM mendixsystem\$attribute/, []],
        [/FROM information_schema\.columns/, []],
        [/FROM mendixsystem\$association/, []],
        [/FROM mendixsystem\$entityidentifier/, [{ short_id: '95', object_sequence: '10' }]],
      ]),
      'sqlserver',
      { database: 'mendix' },
    );

    await expect(
      previewBulkImport(db, 'AMLO.AMLO101', "INSERT INTO [cc$customer] ([id], [name]) VALUES (1, 'x');"),
    ).rejects.toThrow(/cc\$customer \(CC\.Customer\).*select that entity/i);
  });
});

describe('bulk preview values', () => {
  it('returns up to 50 preview rows while still counting all of them', async () => {
    const values = Array.from({ length: 60 }, (_, index) => `('r${index}')`).join(', ');
    const preview = await previewBulkImport(
      customerFake(),
      'MyModule.Customer',
      `INSERT INTO [customer] ([name]) VALUES ${values};`,
    );

    expect(preview.rowCount).toBe(60);
    expect(preview.sampleRows).toHaveLength(50);
    expect(preview.sampleRows[0]).toEqual({ Name: 'r0' });
    expect(preview.sampleRows[49]).toEqual({ Name: 'r49' });
  });

  it('pages the preview rows with offset and limit', async () => {
    const values = Array.from({ length: 30 }, (_, index) => `('r${index}')`).join(', ');
    const sql = `INSERT INTO [customer] ([name]) VALUES ${values};`;

    const second = await previewBulkImport(customerFake(), 'MyModule.Customer', sql, {
      offset: 25,
      limit: 10,
    });

    expect(second.rowCount).toBe(30);
    expect(second.sampleRows).toHaveLength(5);
    expect(second.sampleRows[0]).toEqual({ Name: 'r25' });
    expect(second.sampleRows[4]).toEqual({ Name: 'r29' });
  });

  it('treats empty cells as NULL and evaluates expressions against the database', async () => {
    const db = fakeMendixDb(
      new Map<SqlPattern, unknown[]>([
        [/FROM mendixsystem\$entity\b/, [{ table_name: 'customer' }]],
        [
          /FROM mendixsystem\$attribute/,
          [
            { attribute_name: 'Name', column_name: 'name', type: 30, length: 100, is_auto_number: false },
            { attribute_name: 'Code', column_name: 'code', type: 30, length: 100, is_auto_number: false },
          ],
        ],
        [/FROM information_schema\.columns/, [
          { column_name: 'name', data_type: 'nvarchar' },
          { column_name: 'code', data_type: 'nvarchar' },
        ]],
        [/FROM mendixsystem\$association/, []],
        [/FROM mendixsystem\$entityidentifier/, [{ short_id: '95', object_sequence: '10' }]],
        [/^SELECT CAST\(/, [{ c0: 'ABC', c1: 'DEF' }]],
      ]),
      'sqlserver',
      { database: 'mendix' },
    );

    const preview = await previewBulkImport(
      db,
      'MyModule.Customer',
      "INSERT INTO [customer] ([id], [name], [code]) VALUES (0, N'Ada', (UPPER('abc'))), (0, , (UPPER('def'))),",
    );

    expect(preview.rowCount).toBe(2);
    expect(preview.mappedColumns).toEqual(['Name', 'Code']);
    expect(preview.ignoredColumns).toEqual(['id']);
    expect(preview.sampleRows).toEqual([
      { Name: 'Ada', Code: 'ABC' },
      { Name: '', Code: 'DEF' },
    ]);
  });
});

describe('bulkTemplate', () => {
  it('lists only writable columns and leaves id/managed/auto/binary columns out', async () => {
    const template = await bulkTemplate(customerFake(), 'MyModule.Customer');

    expect(template.entity).toBe('MyModule.Customer');
    expect(template.table).toBe('customer');
    expect(template.filename).toBe('MyModule.Customer_template.sql');
    expect(template.sql).toContain(
      'INSERT INTO [customer]\n    ([name], [parent_id])\nVALUES\n    (NULL, NULL);',
    );
    expect(template.sql).not.toContain('[createddate]');
    expect(template.sql).not.toContain('[autonum]');
    expect(template.sql).not.toContain('[photo]');
    expect(template.sql).not.toContain('[id]');
  });

  it('serves the template for the selected entity', async () => {
    const db = customerFake();
    const app = createApp({ connect: async () => db });
    await request(app).post('/api/connect').set(header).send(connection);

    const res = await request(app)
      .post('/api/bulk/template')
      .set(header)
      .send({ entity: 'MyModule.Customer' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(expect.objectContaining({
      filename: 'MyModule.Customer_template.sql',
      sql: expect.stringContaining('INSERT INTO [customer]'),
    }));
  });
});

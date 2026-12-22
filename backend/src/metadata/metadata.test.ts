import { describe, expect, it } from 'vitest';
import { fakeMendixDb } from '../db/fakeMendixDb';
import { entityDetail, listEntities } from './metadata';

describe('metadata', () => {
  it('lists entities with their table names and specialization flag', async () => {
    const db = fakeMendixDb(
      new Map([
        [
          /FROM mendixsystem\$entity\b/,
          [
            { entity_name: 'Customer', table_name: 'customer', superentity_id: null },
            {
              entity_name: 'VIPCustomer',
              table_name: 'vipcustomer',
              superentity_id: '26740122787512798',
            },
          ],
        ],
      ]),
    );

    await expect(listEntities(db)).resolves.toEqual([
      { entityName: 'Customer', tableName: 'customer', specialization: false },
      { entityName: 'VIPCustomer', tableName: 'vipcustomer', specialization: true },
    ]);
  });

  it('reads attributes and associations for one entity', async () => {
    const db = fakeMendixDb(
      new Map([
        [
          /FROM mendixsystem\$attribute/,
          [
            {
              attribute_name: 'Name',
              column_name: 'name',
              type: 3,
              length: 200,
              is_auto_number: false,
            },
            {
              attribute_name: 'Number',
              column_name: 'number',
              type: 11,
              length: null,
              is_auto_number: true,
            },
          ],
        ],
        [
          /FROM information_schema\.columns/,
          [
            { column_name: 'name', data_type: 'character varying' },
            { column_name: 'number', data_type: 'bigint' },
            { column_name: 'id', data_type: 'bigint' },
          ],
        ],
        [
          /FROM mendixsystem\$association/,
          [
            {
              association_name: 'Customer_Order',
              table_name: 'order',
              parent_column_name: '',
              child_column_name: 'customer_id',
              storage_format: 1,
              entity_table: 'customer',
            },
            {
              association_name: 'Order_Product',
              table_name: 'order_product',
              parent_column_name: 'order_id',
              child_column_name: 'product_id',
              storage_format: 2,
              entity_table: 'customer',
            },
            {
              association_name: 'Customer_Address',
              table_name: 'customer',
              parent_column_name: 'id',
              child_column_name: 'customer_address',
              storage_format: 1,
              entity_table: 'customer',
            },
          ],
        ],
        [/FROM mendixsystem\$entityidentifier/, [{ short_id: '95', object_sequence: '3' }]],
      ]),
    );

    const detail = await entityDetail(db, 'Customer');

    expect(detail.attributes).toEqual([
      {
        name: 'Name',
        column: 'name',
        type: 3,
        length: 200,
        autoNumber: false,
        sqlType: 'character varying',
      },
      { name: 'Number', column: 'number', type: 11, length: null, autoNumber: true, sqlType: 'bigint' },
    ]);
    expect(detail.associations).toEqual([
      {
        name: 'Customer_Order',
        storage: 1,
        table: 'order',
        parentColumn: '',
        childColumn: 'customer_id',
        // The FK is on Order's table, not Customer's: nothing to edit here.
        column: '',
      },
      {
        name: 'Order_Product',
        storage: 2,
        table: 'order_product',
        parentColumn: 'order_id',
        childColumn: 'product_id',
        column: '',
      },
      {
        name: 'Customer_Address',
        storage: 1,
        table: 'customer',
        parentColumn: 'id',
        childColumn: 'customer_address',
        // Column storage on this entity's table: the rows editor can edit it.
        column: 'customer_address',
      },
    ]);
    expect(db.queries).toHaveLength(4);
    expect(db.queries.every((query) => query.params?.[0] === 'Customer')).toBe(true);
  });

  it('leaves sqlType empty when the table has no such column', async () => {
    const db = fakeMendixDb(
      new Map([
        [
          /FROM mendixsystem\$attribute/,
          [
            {
              attribute_name: 'Ghost',
              column_name: 'ghost',
              type: 1,
              length: null,
              is_auto_number: false,
            },
          ],
        ],
        [/FROM information_schema\.columns/, []],
        [/FROM mendixsystem\$association/, []],
        [/FROM mendixsystem\$entityidentifier/, [{ short_id: '95', object_sequence: '3' }]],
      ]),
    );

    const detail = await entityDetail(db, 'Customer');

    expect(detail.attributes[0].sqlType).toBe('');
  });

  it('reads short id and object sequence', async () => {
    const db = fakeMendixDb(
      new Map([
        [/FROM mendixsystem\$attribute/, []],
        [/FROM information_schema\.columns/, []],
        [/FROM mendixsystem\$association/, []],
        [/FROM mendixsystem\$entityidentifier/, [{ short_id: '95', object_sequence: '3' }]],
      ]),
    );

    const detail = await entityDetail(db, 'Customer');

    expect(detail.shortId).toBe(95n);
    expect(detail.objectSequence).toBe(3n);
  });

  it('uses the dialect placeholder', async () => {
    const db = fakeMendixDb(
      new Map([
        [/FROM mendixsystem\$attribute/, []],
        [/FROM information_schema\.columns/, []],
        [/FROM mendixsystem\$association/, []],
        [/FROM mendixsystem\$entityidentifier/, [{ short_id: 95, object_sequence: 3 }]],
      ]),
      'sqlserver',
    );

    await entityDetail(db, 'Customer');

    expect(db.queries.every((query) => query.sql.includes('@p1'))).toBe(true);
    expect(db.queries.some((query) => query.sql.includes('$1'))).toBe(false);
  });

  it('rejects an entity without an identifier row', async () => {
    const db = fakeMendixDb(
      new Map([
        [/FROM mendixsystem\$attribute/, []],
        [/FROM information_schema\.columns/, []],
        [/FROM mendixsystem\$association/, []],
        [/FROM mendixsystem\$entityidentifier/, []],
      ]),
    );

    await expect(entityDetail(db, 'Missing')).rejects.toThrow(/Missing/);
  });
});

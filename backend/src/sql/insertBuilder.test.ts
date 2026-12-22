import { describe, expect, it } from 'vitest';
import { quoteIdent } from './dialect';
import { insertManySql, insertSql } from './insertBuilder';

describe('quoteIdent', () => {
  it('quotes per dialect', () => {
    expect(quoteIdent('postgres', 'my$table')).toBe('"my$table"');
    expect(quoteIdent('sqlserver', 'dbo.my$table')).toBe('[dbo].[my$table]');
  });

  it('quotes each part of a dotted name', () => {
    expect(quoteIdent('postgres', 'public.order')).toBe('"public"."order"');
    expect(quoteIdent('sqlserver', 'dbo.order')).toBe('[dbo].[order]');
  });

  it('escapes quote characters inside identifiers', () => {
    expect(quoteIdent('postgres', 'we"ird')).toBe('"we""ird"');
    expect(quoteIdent('sqlserver', 'we]ird')).toBe('[we]]ird]');
  });
});

describe('insertSql', () => {
  it('parameterizes values', () => {
    const r = insertSql('postgres', 't', [{ name: 'a', value: "o'brien" }]);
    expect(r.sql).toBe('INSERT INTO "t" ("a") VALUES ($1)');
    expect(r.params).toEqual(["o'brien"]);
  });

  it('numbers placeholders in column order', () => {
    const r = insertSql('postgres', 't', [
      { name: 'a', value: 1 },
      { name: 'b', value: 'x' },
    ]);
    expect(r.sql).toBe('INSERT INTO "t" ("a", "b") VALUES ($1, $2)');
    expect(r.params).toEqual([1, 'x']);
  });

  it('uses @p placeholders for SQL Server', () => {
    const r = insertSql('sqlserver', 'dbo.t', [
      { name: 'a', value: 1 },
      { name: 'b', value: 'x' },
    ]);
    expect(r.sql).toBe('INSERT INTO [dbo].[t] ([a], [b]) VALUES (@p1, @p2)');
    expect(r.params).toEqual([1, 'x']);
  });

  it('maps booleans per dialect', () => {
    expect(insertSql('postgres', 't', [{ name: 'b', value: true }]).params).toEqual([true]);
    expect(insertSql('sqlserver', 't', [{ name: 'b', value: true }]).params).toEqual([1]);
    expect(insertSql('postgres', 't', [{ name: 'b', value: false }]).params).toEqual([false]);
    expect(insertSql('sqlserver', 't', [{ name: 'b', value: false }]).params).toEqual([0]);
  });

  it('keeps dates and nulls, and turns bigints into strings', () => {
    const date = new Date('2026-12-23T10:00:00Z');
    const r = insertSql('postgres', 't', [
      { name: 'd', value: date },
      { name: 'n', value: null },
      { name: 'id', value: 26740122787512798n },
    ]);
    expect(r.params).toEqual([date, null, '26740122787512798']);
    expect(r.params[0]).toBe(date);
  });

  it('rejects an empty column list', () => {
    expect(() => insertSql('postgres', 't', [])).toThrow();
  });
});

describe('insertManySql', () => {
  it('emits a multi-row insert', () => {
    const r = insertManySql('postgres', 't', ['a', 'b'], [
      [1, 'x'],
      [2, 'y'],
    ]);
    expect(r.sql).toBe('INSERT INTO "t" ("a", "b") VALUES ($1, $2), ($3, $4)');
    expect(r.params).toEqual([1, 'x', 2, 'y']);
  });

  it('emits a multi-row insert for SQL Server with coerced values', () => {
    const r = insertManySql('sqlserver', 'dbo.t', ['a', 'b'], [
      [true, 1n],
      [false, 2n],
    ]);
    expect(r.sql).toBe('INSERT INTO [dbo].[t] ([a], [b]) VALUES (@p1, @p2), (@p3, @p4)');
    expect(r.params).toEqual([1, '1', 0, '2']);
  });

  it('rejects a row whose width does not match the columns', () => {
    expect(() => insertManySql('postgres', 't', ['a', 'b'], [[1]])).toThrow();
  });

  it('rejects an empty row list', () => {
    expect(() => insertManySql('postgres', 't', ['a'], [])).toThrow();
  });
});

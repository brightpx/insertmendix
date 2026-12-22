import { describe, expect, it } from 'vitest';
import { quoteIdent } from './dialect';
import { insertManySql, insertManyStatements, insertSql } from './insertBuilder';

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

describe('insertManyStatements', () => {
  const rows = Array.from({ length: 2500 }, (_, index) => [index, `name-${index}`]);

  it('splits 2500 rows into 3 statements', () => {
    const statements = insertManyStatements('postgres', 't', ['id', 'name'], rows);
    expect(statements).toHaveLength(3);
    expect(statements.map((statement) => statement.params.length / 2)).toEqual([1000, 1000, 500]);
  });

  it('keeps every row and its order', () => {
    const statements = insertManyStatements('postgres', 't', ['id', 'name'], rows);
    const rebuilt = statements.flatMap((statement) => {
      const chunk: unknown[][] = [];
      for (let i = 0; i < statement.params.length; i += 2) {
        chunk.push(statement.params.slice(i, i + 2));
      }
      return chunk;
    });
    expect(rebuilt).toEqual(rows);
  });

  it('never exceeds the parameter cap', () => {
    const statements = insertManyStatements('sqlserver', 't', ['id', 'name'], rows);
    for (const statement of statements) {
      expect(statement.params.length).toBeLessThanOrEqual(2000);
    }
  });

  it('restarts parameter numbering in every statement', () => {
    const statements = insertManyStatements('postgres', 't', ['id', 'name'], rows);
    for (const statement of statements) {
      expect(statement.sql).toMatch(/VALUES \(\$1, \$2\)/);
      expect(statement.sql).not.toMatch(/\$0\b/);
    }
  });

  it('splits by parameters when rows are wide', () => {
    const wideColumns = Array.from({ length: 10 }, (_, index) => `c${index}`);
    const wideRows = Array.from({ length: 250 }, (_, row) =>
      wideColumns.map((_, column) => row * 10 + column),
    );
    const statements = insertManyStatements('postgres', 't', wideColumns, wideRows);
    expect(statements.map((statement) => statement.params.length)).toEqual([2000, 500]);
  });

  it('honours custom limits', () => {
    const statements = insertManyStatements('postgres', 't', ['id', 'name'], rows.slice(0, 5), {
      maxRows: 2,
    });
    expect(statements.map((statement) => statement.params.length / 2)).toEqual([2, 2, 1]);
  });

  it('rejects a single row wider than the parameter cap', () => {
    expect(() =>
      insertManyStatements('postgres', 't', ['a', 'b', 'c'], [[1, 2, 3]], { maxParams: 2 }),
    ).toThrow();
  });

  it('rejects an empty row list', () => {
    expect(() => insertManyStatements('postgres', 't', ['a'], [])).toThrow();
  });
});

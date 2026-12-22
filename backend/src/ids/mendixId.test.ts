import { describe, expect, it } from 'vitest';
import { decodeId, encodeId, generateIds } from './mendixId';

describe('mendixId', () => {
  it('decodes a real id', () =>
    expect(decodeId(26740122787512798n)).toEqual({ shortId: 95n, sequence: 3n, random: 94n }));

  it('round-trips', () => expect(encodeId(95n, 3n, 94n)).toBe(26740122787512798n));

  it('generates consecutive ids with distinct random suffixes', () => {
    const ids = generateIds(95n, 3n, 3, () => 1n);
    expect(ids).toEqual([encodeId(95n, 3n, 1n), encodeId(95n, 4n, 1n), encodeId(95n, 5n, 1n)]);
  });

  it('rejects out-of-range parts', () => expect(() => encodeId(1n << 16n, 0n, 0n)).toThrow());
});

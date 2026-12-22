/**
 * Mendix object ids are 64-bit values:
 *
 *   id = (shortId << 48) | (sequence << 7) | random
 *
 * JavaScript `number` loses precision above 2^53, so every value here is a
 * `bigint`.
 */

export interface DecodedId {
  shortId: bigint;
  sequence: bigint;
  random: bigint;
}

/** Bits occupied by each part of an id. */
const SHORT_ID_BITS = 16n;
const SEQUENCE_BITS = 41n;
const RANDOM_BITS = 7n;

/** Bit offsets of each part within the 64-bit id. */
const SHORT_ID_SHIFT = SEQUENCE_BITS + RANDOM_BITS; // 48
const SEQUENCE_SHIFT = RANDOM_BITS; // 7

/** Exclusive upper bounds for each part. */
const SHORT_ID_LIMIT = 1n << SHORT_ID_BITS;
const SEQUENCE_LIMIT = 1n << SEQUENCE_BITS;
const RANDOM_LIMIT = 1n << RANDOM_BITS;
const ID_LIMIT = 1n << (SHORT_ID_BITS + SEQUENCE_BITS + RANDOM_BITS);

function assertInRange(name: string, value: bigint, limit: bigint): void {
  if (value < 0n || value >= limit) {
    throw new RangeError(`${name} must be in [0, ${limit - 1n}], got ${value}`);
  }
}

/** Combines the three parts of a Mendix id into the 64-bit id. */
export function encodeId(shortId: bigint, sequence: bigint, random: bigint): bigint {
  assertInRange('shortId', shortId, SHORT_ID_LIMIT);
  assertInRange('sequence', sequence, SEQUENCE_LIMIT);
  assertInRange('random', random, RANDOM_LIMIT);
  return (shortId << SHORT_ID_SHIFT) | (sequence << SEQUENCE_SHIFT) | random;
}

/** Splits a 64-bit Mendix id back into its three parts. */
export function decodeId(id: bigint): DecodedId {
  assertInRange('id', id, ID_LIMIT);
  return {
    shortId: id >> SHORT_ID_SHIFT,
    sequence: (id >> SEQUENCE_SHIFT) & (SEQUENCE_LIMIT - 1n),
    random: id & (RANDOM_LIMIT - 1n),
  };
}

/**
 * Generates `count` consecutive ids, incrementing the sequence from
 * `startSequence`. The random suffix defaults to a random 7-bit value.
 */
export function generateIds(
  shortId: bigint,
  startSequence: bigint,
  count: number,
  random: () => bigint = () => BigInt(Math.floor(Math.random() * 128)),
): bigint[] {
  if (!Number.isInteger(count) || count < 0) {
    throw new RangeError(`count must be a non-negative integer, got ${count}`);
  }
  return Array.from({ length: count }, (_, index) =>
    encodeId(shortId, startSequence + BigInt(index), random()),
  );
}

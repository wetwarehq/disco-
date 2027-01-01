import { describe, expect, it } from 'vitest';
import {
  HEX32,
  U64_MAX,
  compareBytes,
  concat,
  fromHex,
  fromHex32,
  hex,
  lp,
  u64,
  utf8Digest,
} from '../src/ledger/codec.js';

describe('ledger codec', () => {
  it('concatenates byte parts, including empty inputs', () => {
    expect([...concat()]).toEqual([]);
    expect([...concat(new Uint8Array([1, 2]), new Uint8Array(), new Uint8Array([3]))]).toEqual([1, 2, 3]);
  });

  it('length-prefixes buffers and rejects a u32 overflow', () => {
    const prefixed = lp(new Uint8Array([9, 8]));
    expect([...prefixed]).toEqual([0, 0, 0, 2, 9, 8]);
    expect(() => lp({ length: 0x1_0000_0000 } as Uint8Array)).toThrow(new RangeError('length exceeds u32'));
  });

  it('encodes safe numbers and bigints as big-endian u64', () => {
    const expected = [0, 0, 0, 0, 0, 0, 0x01, 0x02];
    expect([...u64(0x0102)]).toEqual(expected);
    expect([...u64(0x0102n)]).toEqual(expected);
    expect([...u64(0)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect([...u64(U64_MAX)]).toEqual([255, 255, 255, 255, 255, 255, 255, 255]);
    expect(u64(Number.MAX_SAFE_INTEGER)).toEqual(u64(BigInt(Number.MAX_SAFE_INTEGER)));
  });

  it('rejects negative, non-safe, and overflowing u64 inputs', () => {
    expect(() => u64(-1)).toThrow(new RangeError('rank or counter is outside u64'));
    expect(() => u64(1.5)).toThrow(new RangeError('rank or counter is outside u64'));
    expect(() => u64(Number.MAX_SAFE_INTEGER + 2)).toThrow(new RangeError('rank or counter is outside u64'));
    expect(() => u64(-1n)).toThrow(new RangeError('counter is outside u64'));
    expect(() => u64(U64_MAX + 1n)).toThrow(new RangeError('counter is outside u64'));
  });

  it('compares, encodes, and decodes bytes', () => {
    const left = new Uint8Array([1, 2]);
    const right = new Uint8Array([1, 3]);
    expect(compareBytes(left, left)).toBe(0);
    expect(compareBytes(left, right)).toBeLessThan(0);
    expect(compareBytes(right, left)).toBeGreaterThan(0);
    expect(hex(new Uint8Array([0x0a, 0xff]))).toBe('0aff');
    expect([...fromHex('0aff')]).toEqual([0x0a, 0xff]);
    expect(fromHex('0aff')).toBeInstanceOf(Uint8Array);
  });

  it('accepts only lowercase 32-byte hex', () => {
    const value = 'ab'.repeat(32);
    expect(HEX32.test(value)).toBe(true);
    expect([...fromHex32(value)]).toEqual([...fromHex(value)]);
    for (const invalid of ['ab'.repeat(31), 'AB'.repeat(32), `${value}00`, 1, null, undefined, '']) {
      expect(() => fromHex32(invalid)).toThrow(new Error('invalid 32-byte hex'));
    }
  });

  it('hashes UTF-8 text through the supplied digest', () => {
    const seen: Uint8Array[] = [];
    const digest = (data: Uint8Array) => {
      seen.push(Uint8Array.from(data));
      return new Uint8Array([data.byteLength]);
    };
    expect([...utf8Digest('é', digest)]).toEqual([2]);
    expect([...seen[0]!]).toEqual([...Buffer.from('é', 'utf8')]);
  });
});

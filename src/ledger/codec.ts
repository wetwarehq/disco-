export const HEX32 = /^[0-9a-f]{64}$/;
export const U64_MAX = 0xffffffffffffffffn;

export function concat(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

export function lp(value: Uint8Array): Uint8Array {
  if (value.length > 0xffffffff) throw new RangeError('length exceeds u32');
  const result = new Uint8Array(4 + value.length);
  new DataView(result.buffer).setUint32(0, value.length, false);
  result.set(value, 4);
  return result;
}

export function u64(value: number | bigint): Uint8Array {
  const ok =
    typeof value === 'bigint'
      ? value >= 0n && value <= U64_MAX
      : Number.isSafeInteger(value) && value >= 0 && BigInt(value) <= U64_MAX;
  if (!ok) {
    throw new RangeError(typeof value === 'bigint' ? 'counter is outside u64' : 'rank or counter is outside u64');
  }
  const result = new Uint8Array(8);
  new DataView(result.buffer).setBigUint64(0, typeof value === 'bigint' ? value : BigInt(value), false);
  return result;
}

export function compareBytes(left: Uint8Array, right: Uint8Array): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

export function hex(value: Uint8Array): string {
  return Buffer.from(value).toString('hex');
}

export function fromHex(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, 'hex'));
}

export function fromHex32(value: unknown): Uint8Array {
  if (typeof value !== 'string' || !HEX32.test(value)) throw new Error('invalid 32-byte hex');
  return fromHex(value);
}

export function utf8Digest(text: string, digest: (data: Uint8Array) => Uint8Array): Uint8Array {
  return digest(Buffer.from(text, 'utf8'));
}

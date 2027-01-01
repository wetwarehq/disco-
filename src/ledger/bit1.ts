import { blake3 } from './blake3.js';
import { HEX32, U64_MAX, concat, fromHex, hex, lp, u64 } from './codec.js';

const SCOPE_RE = /^[a-z0-9_.:/-]{1,64}$/;

export interface Stamp {
  scope: string;
  payload: string;
  challenge: string;
  counter: number;
  bits: number;
}

export function work(scope: string, payload: Uint8Array, challenge: Uint8Array, counter: bigint | number): Uint8Array {
  const value = typeof counter === 'number' ? BigInt(counter) : counter;
  if (!SCOPE_RE.test(scope)) throw new Error('invalid scope');
  if (payload.length !== 32 || challenge.length !== 32) throw new Error('payload and challenge must be 32 bytes');
  const scopeBytes = Buffer.from(scope, 'utf8');
  return blake3(
    concat(
      Buffer.from('bit/1\0', 'utf8'),
      lp(scopeBytes),
      payload,
      challenge,
      u64(value),
    ),
  );
}

export function leadingZeroBits(value: Uint8Array): number {
  let count = 0;
  for (const byte of value) {
    if (byte === 0) {
      count += 8;
      continue;
    }
    count += Math.clz32(byte) - 24;
    break;
  }
  return count;
}

export function mint(scope: string, payload: Uint8Array, challenge: Uint8Array, bits: number): Stamp {
  if (!Number.isInteger(bits) || bits < 0 || bits > 255) throw new RangeError('bits must be a u8');
  if (!SCOPE_RE.test(scope)) throw new Error('invalid scope');
  if (payload.length !== 32 || challenge.length !== 32) throw new Error('payload and challenge must be 32 bytes');
  for (let counter = 0n; counter <= U64_MAX; counter += 1n) {
    if (leadingZeroBits(work(scope, payload, challenge, counter)) >= bits) {
      return { scope, payload: hex(payload), challenge: hex(challenge), counter: Number(counter), bits };
    }
  }
  throw new Error('no u64 counter satisfies the requested work');
}

export function verify(
  stamp: unknown,
  minimum: number,
  knownChallenges: ReadonlySet<string>,
  usedChallenges: Set<string>,
  expected?: { scope?: string; payload?: Uint8Array },
): string | null {
  if (
    stamp === null ||
    typeof stamp !== 'object' ||
    Array.isArray(stamp) ||
    Object.keys(stamp).sort().join(',') !== 'bits,challenge,counter,payload,scope'
  ) {
    return 'bad_stamp';
  }
  const value = stamp as Record<string, unknown>;
  if (
    typeof value.scope !== 'string' ||
    !SCOPE_RE.test(value.scope) ||
    typeof value.payload !== 'string' ||
    !HEX32.test(value.payload) ||
    typeof value.challenge !== 'string' ||
    !HEX32.test(value.challenge) ||
    typeof value.counter !== 'number' ||
    !Number.isSafeInteger(value.counter) ||
    value.counter < 0 ||
    typeof value.bits !== 'number' ||
    !Number.isInteger(value.bits) ||
    value.bits < 0 ||
    value.bits > 255
  ) {
    return 'bad_stamp';
  }
  if (!Number.isInteger(minimum) || minimum < 0 || minimum > 255) throw new RangeError('minimum must be a u8');
  if (value.bits < minimum) return 'weak_stamp';
  const challenge = fromHex(value.challenge);
  const payload = fromHex(value.payload);
  if (expected?.scope !== undefined && value.scope !== expected.scope) return 'stamp_mismatch';
  if (expected?.payload !== undefined && !Buffer.from(payload).equals(Buffer.from(expected.payload))) {
    return 'stamp_mismatch';
  }
  if (!knownChallenges.has(value.challenge) || usedChallenges.has(value.challenge)) return 'stale_challenge';
  if (leadingZeroBits(work(value.scope, payload, challenge, value.counter)) < value.bits) return 'stamp_mismatch';
  usedChallenges.add(value.challenge);
  return null;
}

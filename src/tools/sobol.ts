/**
 * Zero-dependency Sobol Quasi-Monte Carlo (t,s)-sequence generator.
 *
 * Uses Joe & Kuo (2010) primitive polynomials & initial direction numbers
 * (up to D = 32) with Gray-code recurrence and deterministic SHA-256-seeded
 * base-2 digital shift scrambling (RQMC) for exact (t,m,s)-net stratification
 * at N = 2^m and deterministic tulip trace replay (never calls Math.random).
 */

import { createHash } from 'node:crypto';

export const MAX_SOBOL_DIM = 32;
const BITS = 32;
const INV_2_32 = 1 / 4294967296;

/**
 * Joe & Kuo (2010) direction number specs for dimensions 2..32:
 * [degree s, polynomial coefficient bits a, initial odd direction numbers m_1..m_s].
 */
const JOE_KUO_SPECS: readonly (readonly [number, number, readonly number[]])[] = [
  [1, 0, [1]],
  [2, 1, [1, 1]],
  [3, 1, [1, 3, 7]],
  [3, 2, [1, 1, 5]],
  [4, 1, [1, 3, 1, 1]],
  [4, 4, [1, 1, 3, 7]],
  [5, 2, [1, 3, 3, 9, 9]],
  [5, 4, [1, 3, 7, 13, 3]],
  [5, 7, [1, 1, 5, 11, 27]],
  [5, 11, [1, 3, 5, 1, 15]],
  [5, 13, [1, 1, 7, 3, 29]],
  [5, 14, [1, 3, 7, 7, 21]],
  [6, 1, [1, 1, 1, 9, 23, 37]],
  [6, 13, [1, 3, 3, 5, 19, 33]],
  [6, 16, [1, 1, 3, 13, 11, 7]],
  [6, 19, [1, 1, 7, 13, 25, 5]],
  [6, 22, [1, 3, 5, 11, 7, 11]],
  [6, 25, [1, 1, 1, 3, 13, 39]],
  [7, 1, [1, 3, 1, 15, 17, 63, 13]],
  [7, 4, [1, 1, 5, 5, 1, 27, 33]],
  [7, 7, [1, 3, 3, 3, 25, 17, 115]],
  [7, 8, [1, 1, 3, 15, 29, 15, 41]],
  [7, 14, [1, 3, 1, 7, 3, 23, 79]],
  [7, 19, [1, 3, 7, 9, 31, 29, 17]],
  [7, 21, [1, 1, 5, 13, 11, 3, 29]],
  [7, 28, [1, 3, 1, 9, 5, 21, 119]],
  [7, 31, [1, 1, 3, 1, 23, 13, 75]],
  [7, 32, [1, 3, 3, 11, 27, 31, 73]],
  [7, 37, [1, 1, 7, 7, 19, 25, 105]],
  [7, 41, [1, 3, 5, 5, 21, 9, 7]],
  [7, 42, [1, 1, 1, 15, 5, 49, 59]],
];

function buildDirectionNumbers(dim: number): Uint32Array[] {
  const dirs: Uint32Array[] = [];
  // Dimension 0: Van der Corput base-2
  const v0 = new Uint32Array(BITS);
  for (let i = 0; i < BITS; i++) {
    v0[i] = (1 << (BITS - 1 - i)) >>> 0;
  }
  dirs.push(v0);

  for (let d = 1; d < dim; d++) {
    const [s, a, m] = JOE_KUO_SPECS[d - 1]!;
    const v = new Uint32Array(BITS);
    for (let i = 0; i < s; i++) {
      v[i] = (m[i]! << (BITS - 1 - i)) >>> 0;
    }
    for (let i = s; i < BITS; i++) {
      let val = (v[i - s]! ^ (v[i - s]! >>> s)) >>> 0;
      for (let k = 1; k < s; k++) {
        if (((a >>> (s - 1 - k)) & 1) !== 0) {
          val = (val ^ v[i - k]!) >>> 0;
        }
      }
      v[i] = val;
    }
    dirs.push(v);
  }
  return dirs;
}

function digitalShiftMask(dim: number, seed: string): Uint32Array {
  const shifts = new Uint32Array(dim);
  let offset = 0;
  let counter = 0;
  let buf = Buffer.alloc(0);
  for (let d = 0; d < dim; d++) {
    if (offset + 4 > buf.length) {
      buf = createHash('sha256').update(`sobol-shift:${seed}:${counter++}`).digest();
      offset = 0;
    }
    shifts[d] = buf.readUInt32BE(offset);
    offset += 4;
  }
  return shifts;
}

function ctz32(x: number): number {
  let n = 0;
  let v = x >>> 0;
  if (v === 0) return 32;
  while ((v & 1) === 0) {
    v >>>= 1;
    n++;
  }
  return n;
}

export type SobolScramble = 'digital-shift' | 'none';

export interface SobolOptions {
  scramble?: SobolScramble;
  skip?: number;
}

export class SobolSequence {
  readonly dim: number;
  readonly seed: string;
  readonly scramble: SobolScramble;
  private readonly dirs: Uint32Array[];
  private readonly shifts: Uint32Array;
  private readonly state: Uint32Array;
  private index = 0;

  constructor(dim: number, seed = 'default', opts: SobolOptions = {}) {
    if (!Number.isInteger(dim) || dim < 1 || dim > MAX_SOBOL_DIM) {
      throw new RangeError(`Sobol dim must be an integer in [1, ${MAX_SOBOL_DIM}], got ${dim}`);
    }
    this.dim = dim;
    this.seed = seed;
    this.scramble = opts.scramble ?? 'digital-shift';
    this.dirs = buildDirectionNumbers(dim);
    this.shifts = this.scramble === 'digital-shift' ? digitalShiftMask(dim, seed) : new Uint32Array(dim);
    this.state = new Uint32Array(dim);
    const skip = Math.max(0, Math.trunc(opts.skip ?? 0));
    for (let i = 0; i < skip; i++) {
      this.next();
    }
  }

  /** Return the next point in [0, 1)^dim using Gray-code Sobol recurrence. */
  next(): number[] {
    const out = new Array<number>(this.dim);
    if (this.index > 0) {
      const bit = ctz32(this.index);
      for (let d = 0; d < this.dim; d++) {
        this.state[d] = (this.state[d]! ^ this.dirs[d]![bit]!) >>> 0;
      }
    }
    for (let d = 0; d < this.dim; d++) {
      const scrambled = (this.state[d]! ^ this.shifts[d]!) >>> 0;
      out[d] = scrambled * INV_2_32;
    }
    this.index++;
    return out;
  }

  /** Draw n consecutive points from the sequence. */
  take(n: number): number[][] {
    const count = Math.max(0, Math.trunc(n));
    const pts: number[][] = [];
    for (let i = 0; i < count; i++) {
      pts.push(this.next());
    }
    return pts;
  }
}

/** Convenience helper: generate `count` deterministic Sobol points in [0, 1)^dim. */
export function sobolPoints(dim: number, count: number, seed: string, opts: SobolOptions = {}): number[][] {
  return new SobolSequence(dim, seed, opts).take(count);
}

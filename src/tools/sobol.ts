import { blake3 } from '../ledger/blake3.js';

export const SOBOL_MAX_DIMENSIONS = 32;
const SOBOL_BITS = 32;
const INV_2_POW_32 = 1 / 0x1_0000_0000;

interface DirectionSpec {
  s: number;
  a: number;
  m: readonly number[];
}

/**
 * Joe & Kuo (2008/2010) direction numbers (`new-joe-kuo-6.21201`) for dimensions 2..32.
 * Dimension 1 (index 0) is the base-2 van der Corput sequence.
 */
const JOE_KUO_SPECS: readonly DirectionSpec[] = [
  { s: 1, a: 0, m: [1] },
  { s: 2, a: 1, m: [1, 3] },
  { s: 3, a: 1, m: [1, 3, 1] },
  { s: 3, a: 2, m: [1, 1, 1] },
  { s: 4, a: 1, m: [1, 1, 3, 3] },
  { s: 4, a: 4, m: [1, 3, 5, 13] },
  { s: 5, a: 2, m: [1, 1, 5, 5, 17] },
  { s: 5, a: 4, m: [1, 1, 5, 5, 5] },
  { s: 5, a: 7, m: [1, 1, 7, 11, 19] },
  { s: 5, a: 11, m: [1, 1, 5, 1, 1] },
  { s: 5, a: 13, m: [1, 1, 1, 3, 11] },
  { s: 5, a: 14, m: [1, 3, 5, 5, 31] },
  { s: 6, a: 1, m: [1, 3, 3, 9, 7, 49] },
  { s: 6, a: 13, m: [1, 1, 1, 15, 21, 21] },
  { s: 6, a: 16, m: [1, 3, 1, 13, 27, 49] },
  { s: 6, a: 19, m: [1, 1, 1, 15, 7, 5] },
  { s: 6, a: 22, m: [1, 3, 1, 15, 13, 25] },
  { s: 6, a: 25, m: [1, 1, 5, 5, 19, 61] },
  { s: 7, a: 1, m: [1, 3, 7, 11, 23, 15, 103] },
  { s: 7, a: 4, m: [1, 3, 7, 13, 13, 15, 69] },
  { s: 7, a: 7, m: [1, 1, 3, 13, 7, 35, 63] },
  { s: 7, a: 8, m: [1, 3, 5, 9, 1, 25, 53] },
  { s: 7, a: 14, m: [1, 3, 1, 13, 9, 35, 107] },
  { s: 7, a: 19, m: [1, 3, 1, 5, 27, 61, 31] },
  { s: 7, a: 21, m: [1, 1, 5, 11, 19, 41, 61] },
  { s: 7, a: 28, m: [1, 3, 5, 3, 3, 13, 69] },
  { s: 7, a: 31, m: [1, 1, 7, 13, 1, 19, 1] },
  { s: 7, a: 32, m: [1, 3, 7, 5, 13, 19, 59] },
  { s: 7, a: 37, m: [1, 1, 3, 9, 25, 29, 41] },
  { s: 7, a: 41, m: [1, 3, 5, 13, 23, 1, 55] },
  { s: 7, a: 42, m: [1, 3, 7, 3, 13, 59, 17] },
];

function buildDirectionNumbers(): readonly Uint32Array[] {
  const table: Uint32Array[] = [];

  // Dimension 0: van der Corput base-2
  const d0 = new Uint32Array(SOBOL_BITS);
  for (let k = 0; k < SOBOL_BITS; k += 1) {
    d0[k] = (1 << (SOBOL_BITS - 1 - k)) >>> 0;
  }
  table.push(d0);

  for (const spec of JOE_KUO_SPECS) {
    const v = new Uint32Array(SOBOL_BITS);
    const { s, a, m } = spec;
    for (let k = 0; k < s; k += 1) {
      v[k] = (m[k]! << (SOBOL_BITS - 1 - k)) >>> 0;
    }
    for (let k = s; k < SOBOL_BITS; k += 1) {
      let val = (v[k - s]! ^ (v[k - s]! >>> s)) >>> 0;
      for (let i = 1; i < s; i += 1) {
        if (((a >>> (s - 1 - i)) & 1) !== 0) {
          val = (val ^ v[k - i]!) >>> 0;
        }
      }
      v[k] = val;
    }
    table.push(v);
  }

  return table;
}

const DIRECTION_NUMBERS = buildDirectionNumbers();
const encoder = new TextEncoder();

function reverseBits32(x: number): number {
  x = ((x >>> 1) & 0x55555555) | ((x & 0x55555555) << 1);
  x = ((x >>> 2) & 0x33333333) | ((x & 0x33333333) << 2);
  x = ((x >>> 4) & 0x0f0f0f0f) | ((x & 0x0f0f0f0f) << 4);
  x = ((x >>> 8) & 0x00ff00ff) | ((x & 0x00ff00ff) << 8);
  return ((x >>> 16) | (x << 16)) >>> 0;
}

/**
 * Burley (2020) hash-based nested uniform (Owen) scramble via Laine-Karras permutation.
 * Preserves all dyadic (t, m, s)-net stratification properties while removing zero-origin bias.
 */
function laineKarrasPermutation(x: number, seed: number): number {
  x = (x + seed) >>> 0;
  x = (x ^ Math.imul(x, 0x6c50b47c)) >>> 0;
  x = (x ^ Math.imul(x, 0xb82f1e52)) >>> 0;
  x = (x ^ Math.imul(x, 0xc7afe638)) >>> 0;
  x = (x ^ Math.imul(x, 0x8d22f6e6)) >>> 0;
  return x >>> 0;
}

export function owenScramble32(x: number, seed: number): number {
  return reverseBits32(laineKarrasPermutation(reverseBits32(x >>> 0), seed >>> 0));
}

export function deriveSobolSeed(material: string): string {
  const digest = blake3(encoder.encode(material));
  return Buffer.from(digest.subarray(0, 16)).toString('hex');
}

function dimensionScrambleSeed(seed: string, dimension: number): number {
  const digest = blake3(encoder.encode(`${seed}:sobol:d:${dimension}`));
  return new DataView(digest.buffer, digest.byteOffset, digest.byteLength).getUint32(0, true);
}

export interface SobolOptions {
  dimensions: number;
  seed?: string;
  scramble?: boolean;
}

export interface SobolPoint {
  index: number;
  values: readonly number[];
}

export class SobolSequence {
  readonly dimensions: number;
  readonly seed: string;
  readonly scrambled: boolean;
  private readonly dimSeeds: Uint32Array;

  constructor(options: SobolOptions) {
    const { dimensions, seed = '0'.repeat(32), scramble = true } = options;
    if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > SOBOL_MAX_DIMENSIONS) {
      throw new RangeError(`Sobol dimensions must be an integer in 1..${SOBOL_MAX_DIMENSIONS}`);
    }
    this.dimensions = dimensions;
    this.seed = seed;
    this.scrambled = scramble;
    this.dimSeeds = new Uint32Array(dimensions);
    if (scramble) {
      for (let d = 0; d < dimensions; d += 1) {
        this.dimSeeds[d] = dimensionScrambleSeed(seed, d);
      }
    }
  }

  /**
   * Evaluates the Gray-code Sobol point at `index` (>= 0) in `[0, 1)^d`.
   * Pure and random-access: safe for deterministic tulip trace replay.
   */
  at(index: number): number[] {
    if (!Number.isInteger(index) || index < 0 || index > 0xffff_ffff) {
      throw new RangeError('Sobol index must be a 32-bit unsigned integer');
    }
    const gray = (index ^ (index >>> 1)) >>> 0;
    const result = new Array<number>(this.dimensions);
    for (let d = 0; d < this.dimensions; d += 1) {
      const dir = DIRECTION_NUMBERS[d]!;
      let bits = 0;
      let g = gray;
      let bit = 0;
      while (g !== 0) {
        if ((g & 1) !== 0) bits = (bits ^ dir[bit]!) >>> 0;
        g >>>= 1;
        bit += 1;
      }
      if (this.scrambled) {
        bits = owenScramble32(bits, this.dimSeeds[d]!);
      }
      result[d] = bits * INV_2_POW_32;
    }
    return result;
  }

  /**
   * Evaluates `count` consecutive Sobol points starting at `startIndex`.
   */
  batch(startIndex: number, count: number): SobolPoint[] {
    if (!Number.isInteger(count) || count < 0) {
      throw new RangeError('Sobol batch count must be a non-negative integer');
    }
    const points: SobolPoint[] = [];
    for (let i = 0; i < count; i += 1) {
      const index = startIndex + i;
      points.push({ index, values: this.at(index) });
    }
    return points;
  }
}

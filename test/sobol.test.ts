import { describe, expect, it } from 'vitest';
import {
  SOBOL_MAX_DIMENSIONS,
  SobolSequence,
  deriveSobolSeed,
  owenScramble32,
} from '../src/tools/sobol.js';

describe('SobolSequence', () => {
  it('generates exact unscrambled 1D van der Corput Gray-code points', () => {
    const seq = new SobolSequence({ dimensions: 1, scramble: false });
    const first8 = Array.from({ length: 8 }, (_, i) => seq.at(i)[0]);
    expect(first8).toEqual([0, 0.5, 0.75, 0.25, 0.375, 0.875, 0.625, 0.125]);
  });

  it('preserves 1D dyadic stratification across all 32 dimensions (unscrambled and scrambled)', () => {
    for (const scramble of [false, true]) {
      const seq = new SobolSequence({
        dimensions: SOBOL_MAX_DIMENSIONS,
        seed: deriveSobolSeed('stratification-test'),
        scramble,
      });
      const n = 16;
      const pts = seq.batch(0, n);
      for (let d = 0; d < SOBOL_MAX_DIMENSIONS; d += 1) {
        const bins = new Set<number>();
        for (const pt of pts) {
          const v = pt.values[d]!;
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThan(1);
          bins.add(Math.floor(v * n));
        }
        expect(bins.size).toBe(n);
      }
    }
  });

  it('preserves 2D elementary interval (t, m, 2)-net balance for N=16 in dims (0, 1)', () => {
    const seq = new SobolSequence({
      dimensions: 2,
      seed: deriveSobolSeed('2d-net'),
      scramble: true,
    });
    const pts = seq.batch(0, 16);
    const cells = new Set<string>();
    for (const pt of pts) {
      const bx = Math.floor(pt.values[0]! * 4);
      const by = Math.floor(pt.values[1]! * 4);
      cells.add(`${bx},${by}`);
    }
    expect(cells.size).toBe(16);
  });

  it('is deterministic for a given seed and differs across distinct seeds', () => {
    const a1 = new SobolSequence({ dimensions: 8, seed: deriveSobolSeed('scene-a') });
    const a2 = new SobolSequence({ dimensions: 8, seed: deriveSobolSeed('scene-a') });
    const b = new SobolSequence({ dimensions: 8, seed: deriveSobolSeed('scene-b') });

    expect(a1.batch(0, 10)).toEqual(a2.batch(0, 10));
    expect(a1.at(0)).not.toEqual(b.at(0));
    expect(a1.at(3)).not.toEqual(b.at(3));
  });

  it('owenScramble32 is deterministic and bijective over 4-bit top prefixes', () => {
    const seed = 0x9e3779b9;
    const seen = new Set<number>();
    for (let i = 0; i < 16; i += 1) {
      const x = (i << 28) >>> 0;
      const y = owenScramble32(x, seed);
      expect(y).toBe(owenScramble32(x, seed));
      seen.add(y >>> 28);
    }
    expect(seen.size).toBe(16);
  });

  it('validates dimension and index bounds', () => {
    expect(() => new SobolSequence({ dimensions: 0 })).toThrow(RangeError);
    expect(() => new SobolSequence({ dimensions: SOBOL_MAX_DIMENSIONS + 1 })).toThrow(RangeError);
    const seq = new SobolSequence({ dimensions: 3 });
    expect(() => seq.at(-1)).toThrow(RangeError);
    expect(() => seq.at(1.5)).toThrow(RangeError);
  });
});

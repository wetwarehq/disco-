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

  it('matches Joe-Kuo new-joe-kuo-6.21201 initial direction numbers in dimensions 29-32', () => {
    const seq = new SobolSequence({ dimensions: 32, scramble: false });
    // Gray-code index i=1 uses v[0] (= m_1/2), i=3 uses v[1] (= m_2/4), i=7 uses v[2] (= m_3/8),
    // i=15 uses v[3] (= m_4/16), i=31 uses v[4] (= m_5/32), i=63 uses v[5] (= m_6/64), i=127 uses v[6] (= m_7/128).
    // Check index 63 (gray = 32 = 1 << 5 -> v[5] = m_6 / 64) and index 127 (gray = 64 = 1 << 6 -> v[6] = m_7 / 128).
    const p63 = seq.at(63);
    const p127 = seq.at(127);
    expect([p63[28], p63[29], p63[30], p63[31]]).toEqual([19 / 64, 29 / 64, 1 / 64, 59 / 64]);
    expect([p127[28], p127[29], p127[30], p127[31]]).toEqual([59 / 128, 41 / 128, 55 / 128, 17 / 128]);
  });

  it('validates dimension and index bounds', () => {
    expect(() => new SobolSequence({ dimensions: 0 })).toThrow(RangeError);
    expect(() => new SobolSequence({ dimensions: SOBOL_MAX_DIMENSIONS + 1 })).toThrow(RangeError);
    const seq = new SobolSequence({ dimensions: 3 });
    expect(() => seq.at(-1)).toThrow(RangeError);
    expect(() => seq.at(1.5)).toThrow(RangeError);
  });
});

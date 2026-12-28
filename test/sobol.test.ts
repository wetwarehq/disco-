import { describe, expect, it } from 'vitest';
import { MAX_SOBOL_DIM, SobolSequence, sobolPoints } from '../src/tools/sobol.js';

describe('SobolSequence', () => {
  it('produces exact 1D (t,m,s)-net stratification for N = 2^m across all dimensions', () => {
    const dim = 16;
    const n = 16; // 2^4
    const pts = sobolPoints(dim, n, 'test-seed-net');
    expect(pts).toHaveLength(n);
    for (let d = 0; d < dim; d++) {
      const bins = new Set<number>();
      for (const p of pts) {
        expect(p[d]).toBeGreaterThanOrEqual(0);
        expect(p[d]).toBeLessThan(1);
        bins.add(Math.floor(p[d]! * n));
      }
      // Every 1/N stratum in [0, 1) is hit exactly once!
      expect(bins.size).toBe(n);
    }
  });

  it('is strictly deterministic for identical seeds and distinct for different seeds', () => {
    const a = sobolPoints(8, 4, 'scene-1');
    const b = sobolPoints(8, 4, 'scene-1');
    const c = sobolPoints(8, 4, 'scene-2');
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
  });

  it('supports up to MAX_SOBOL_DIM and rejects out-of-range dimensions', () => {
    const pts = sobolPoints(MAX_SOBOL_DIM, 4, 'max-dim');
    expect(pts).toHaveLength(4);
    expect(pts[0]).toHaveLength(MAX_SOBOL_DIM);
    expect(() => new SobolSequence(0, 'x')).toThrow(RangeError);
    expect(() => new SobolSequence(MAX_SOBOL_DIM + 1, 'x')).toThrow(RangeError);
  });
});

import { describe, expect, it } from 'vitest';
import {
  COARSE_ABSTRACTION,
  computeAbstractionLoss,
  EffectDomain,
  normalizeAbstraction,
  reducedProduct,
  refineAbstraction,
} from '../src/lattice/abstraction.js';
import { type EffectTag } from '../src/lattice/analysis.js';

const tags: EffectTag[] = ['untrusted', 'secret', 'exec', 'eval', 'fs-write', 'network'];

function subsets(): EffectTag[][] {
  return Array.from({ length: 1 << tags.length }, (_, mask) =>
    tags.filter((_, index) => (mask & (1 << index)) !== 0),
  );
}

describe('lattice abstraction domains', () => {
  it('is sound for every EffectTag subset', () => {
    for (const concrete of subsets()) {
      expect(EffectDomain.gammaContains(EffectDomain.alpha(concrete), concrete)).toBe(true);
    }
  });

  it('keeps reduced-product joins monotone and sound', () => {
    const product = reducedProduct(EffectDomain, EffectDomain, (left, right) => [left, right]);
    const values = subsets().map((concrete) => product.alpha(concrete));
    for (const left of values) {
      expect(product.gammaContains(left, left[0].tags)).toBe(true);
      for (const right of values) {
        const joined = product.lattice.join(left, right);
        expect(product.leq(left, joined)).toBe(true);
        expect(product.leq(right, joined)).toBe(true);
        expect(product.gammaContains(joined, [...left[0].tags, ...right[0].tags])).toBe(true);
      }
    }
  });

  it('refines monotonically and increments the generation only on growth', () => {
    const first = refineAbstraction(COARSE_ABSTRACTION, ['src/b.ts', 'src/a.ts', 'src/a.ts']);
    expect(first).toEqual({ generation: 1, symbolScopedFiles: ['src/a.ts', 'src/b.ts'] });
    expect(refineAbstraction(first, ['src/a.ts'])).toEqual(first);
    expect(refineAbstraction(first, ['src/c.ts'])).toEqual({
      generation: 2,
      symbolScopedFiles: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
    });
    expect(normalizeAbstraction(first, ['src/b.ts'])).toEqual({
      generation: 1,
      symbolScopedFiles: ['src/b.ts'],
    });
  });

  it('bounds loss and handles empty denominators', () => {
    expect(computeAbstractionLoss({ real: 0, spurious: 0, coarseFiles: 0, totalFlaggedFiles: 0 })).toEqual({
      falsePositiveRate: 0,
      coarseness: 0,
      loss: 0,
      verified: 0,
      spurious: 0,
      real: 0,
    });
    expect(computeAbstractionLoss({ real: 0, spurious: 1, coarseFiles: 1, totalFlaggedFiles: 1 })).toMatchObject({
      falsePositiveRate: 1,
      coarseness: 1,
      loss: 1,
    });
    expect(computeAbstractionLoss({ real: 1, spurious: 0, coarseFiles: 0, totalFlaggedFiles: 1 }).loss).toBe(0);
    expect(computeAbstractionLoss({ real: 0, spurious: 0, coarseFiles: 1, totalFlaggedFiles: 1 }).loss).toBe(0.3);
  });
});

import {
  effectValueFromTags,
  EffectLattice,
  type EffectLatticeValue,
  type EffectTag,
  type JoinSemilattice,
} from './analysis.js';

export interface AbstractDomain<C, A> {
  lattice: JoinSemilattice<A>;
  leq(a: A, b: A): boolean;
  alpha(concrete: C): A;
  gammaContains(abstract: A, concrete: C): boolean;
}

export function reducedProduct<C, A, B>(
  d1: AbstractDomain<C, A>,
  d2: AbstractDomain<C, B>,
  reduce: (a: A, b: B) => [A, B],
): AbstractDomain<C, [A, B]> {
  const lattice: JoinSemilattice<[A, B]> = {
    bottom: () => [d1.lattice.bottom(), d2.lattice.bottom()],
    top: () => [d1.lattice.top(), d2.lattice.top()],
    join(left, right) {
      const [a, b] = reduce(d1.lattice.join(left[0], right[0]), d2.lattice.join(left[1], right[1]));
      return [a, b];
    },
    equals(left, right) {
      return d1.lattice.equals(left[0], right[0]) && d2.lattice.equals(left[1], right[1]);
    },
  };
  return {
    lattice,
    leq: (a, b) => d1.leq(a[0], b[0]) && d2.leq(a[1], b[1]),
    alpha(concrete) {
      return reduce(d1.alpha(concrete), d2.alpha(concrete));
    },
    gammaContains: (abstract, concrete) =>
      d1.gammaContains(abstract[0], concrete) && d2.gammaContains(abstract[1], concrete),
  };
}

export interface AbstractionConfig {
  generation: number;
  symbolScopedFiles: string[];
}

export const COARSE_ABSTRACTION: AbstractionConfig = { generation: 0, symbolScopedFiles: [] };

export function refineAbstraction(config: AbstractionConfig, files: Iterable<string>): AbstractionConfig {
  const symbolScopedFiles = [...new Set([...config.symbolScopedFiles, ...files])].sort();
  const grew = symbolScopedFiles.length > new Set(config.symbolScopedFiles).size;
  return {
    generation: config.generation + (grew ? 1 : 0),
    symbolScopedFiles,
  };
}

export function normalizeAbstraction(
  config: AbstractionConfig,
  existingFiles: Iterable<string>,
): AbstractionConfig {
  const existing = new Set(existingFiles);
  return {
    generation: config.generation,
    symbolScopedFiles: [...new Set(config.symbolScopedFiles)].filter((file) => existing.has(file)).sort(),
  };
}

export interface AbstractionLoss {
  falsePositiveRate: number;
  coarseness: number;
  loss: number;
  verified: number;
  spurious: number;
  real: number;
}

export function computeAbstractionLoss(input: {
  real: number;
  spurious: number;
  coarseFiles: number;
  totalFlaggedFiles: number;
}): AbstractionLoss {
  const { real, spurious, coarseFiles, totalFlaggedFiles } = input;
  const total = real + spurious;
  const falsePositiveRate = total === 0 ? 0 : spurious / total;
  const coarseness = totalFlaggedFiles === 0 ? 0 : coarseFiles / totalFlaggedFiles;
  const loss = Math.max(0, Math.min(1, Math.round((0.7 * falsePositiveRate + 0.3 * coarseness) * 10_000) / 10_000));
  return { falsePositiveRate, coarseness, loss, verified: total, spurious, real };
}

export const EffectDomain: AbstractDomain<EffectTag[], EffectLatticeValue> = {
  get lattice() {
    return EffectLattice;
  },
  leq(a, b) {
    return b.kind === 'top' || (a.kind !== 'top' && a.tags.every((tag) => b.tags.includes(tag)));
  },
  alpha(concrete) {
    return effectValueFromTags(concrete);
  },
  gammaContains(abstract, concrete) {
    return abstract.kind === 'top' || concrete.every((tag) => abstract.tags.includes(tag));
  },
};

import { describe, expect, it } from 'vitest';
import {
  alignmentSkew,
  buildOrthogonal,
  cayleyOrthogonal,
  dot,
  eulerRotation,
  householderOrthogonal,
  matMul,
  matTransposeMul,
  matVec,
  norm,
  normalize,
} from '../src/sheaf/orthogonal.js';
import {
  applyLaplacian,
  buildSheafLaplacian,
  dirichletEnergy,
  symMatrixPow,
} from '../src/sheaf/laplacian.js';
import { buildEdgeRestrictionMaps, diffuseSheaf } from '../src/sheaf/diffusion.js';
import type { SheafEdge } from '../src/sheaf/types.js';

function expectIdentity(m: Float32Array, d: number, tol = 1e-4): void {
  for (let r = 0; r < d; r += 1) {
    for (let c = 0; c < d; c += 1) {
      expect(m[r * d + c]).toBeCloseTo(r === c ? 1 : 0, -Math.log10(tol));
    }
  }
}

describe('sheaf orthogonal parameterizations (O(d))', () => {
  it('cayley retraction produces exact orthogonal matrices Q^T Q = I_d', () => {
    const d = 6;
    const params = new Float32Array((d * (d - 1)) / 2);
    for (let i = 0; i < params.length; i += 1) params[i] = Math.sin(i + 1) * 0.8;
    const q = buildOrthogonal(params, d, 'cayley');
    expectIdentity(matTransposeMul(q, q, d), d);
  });

  it('householder product produces exact orthogonal matrices Q^T Q = I_d', () => {
    const d = 5;
    const params = new Float32Array((d * (d - 1)) / 2);
    for (let i = 0; i < params.length; i += 1) params[i] = Math.cos(i * 1.3) * 0.7;
    const q = householderOrthogonal(params, d);
    expectIdentity(matTransposeMul(q, q, d), d);
  });

  it('euler 2D and 3D rotations are orthogonal', () => {
    const q2 = eulerRotation(new Float32Array([0.17]), 2);
    expectIdentity(matTransposeMul(q2, q2, 2), 2);
    const q3 = eulerRotation(new Float32Array([0.12, -0.25, 0.33]), 3);
    expectIdentity(matTransposeMul(q3, q3, 3), 3);
  });

  it('alignmentSkew + Cayley rotates u toward v while preserving L2 norm', () => {
    const u = normalize(new Float32Array([1, 0, 0, 0]));
    const v = normalize(new Float32Array([0.2, 0.9, 0.3, 0.1]));
    const q = cayleyOrthogonal(alignmentSkew(u, v, 0.8), 4);
    const transported = matVec(q, u, 4);
    expect(norm(transported)).toBeCloseTo(1, 4);
    expect(dot(transported, v)).toBeGreaterThan(dot(u, v));
  });
});

describe('cellular sheaf Laplacian & discrete diffusion', () => {
  it('symMatrixPow computes exact inverse square root for SPD matrices', () => {
    const d = 3;
    const a = new Float32Array([
      4, 1, 0.5,
      1, 3, 0.2,
      0.5, 0.2, 2,
    ]);
    const invSqrt = symMatrixPow(a, d, -0.5);
    const check = matMul(matMul(invSqrt, a, d), invSqrt, d);
    expectIdentity(check, d, 1e-3);
  });

  it.each(['bundle', 'diag', 'general'] as const)(
    'builds PSD symmetric normalized Laplacian and decays Dirichlet energy (%s)',
    (mapType) => {
      const d = 4;
      const stalks = [
        normalize(new Float32Array([1, 0.2, 0, 0.1])),
        normalize(new Float32Array([0.8, 0.5, 0.1, -0.1])),
        normalize(new Float32Array([-0.2, 0.9, 0.3, 0.2])),
      ];
      const m01 = buildEdgeRestrictionMaps(stalks[0]!, stalks[1]!, d, mapType, 'cayley');
      const m12 = buildEdgeRestrictionMaps(stalks[1]!, stalks[2]!, d, mapType, 'cayley');
      const edges: SheafEdge[] = [
        {
          sourceIdx: 0,
          targetIdx: 1,
          sourceKey: 't0',
          targetKey: 't1',
          weight: 0.8,
          nomenclatureScore: 0.8,
          embeddingScore: 0.8,
          sharedSymbols: ['WET-198'],
          ...m01,
        },
        {
          sourceIdx: 1,
          targetIdx: 2,
          sourceKey: 't1',
          targetKey: 't2',
          weight: 0.6,
          nomenclatureScore: 0.5,
          embeddingScore: 0.7,
          sharedSymbols: ['WET-198'],
          ...m12,
        },
      ];

      const res = diffuseSheaf(stalks, edges, {
        d,
        mapType,
        orthMap: 'cayley',
        addLp: true,
        addHp: true,
        steps: 3,
        stepSize: 0.4,
        nonlinear: false,
        conflictThreshold: 0.45,
      });

      expect(res.initialEnergy).toBeGreaterThanOrEqual(0);
      expect(res.finalEnergy).toBeGreaterThanOrEqual(0);
      expect(res.finalEnergy).toBeLessThanOrEqual(res.initialEnergy + 1e-5);
      expect(res.laplacian.finalD).toBe(d + 2);

      // Symmetry check: <y, L x> == <L y, x>
      const flatX = new Float32Array(3 * res.laplacian.finalD);
      const flatY = new Float32Array(3 * res.laplacian.finalD);
      for (let i = 0; i < flatX.length; i += 1) {
        flatX[i] = Math.sin(i + 1);
        flatY[i] = Math.cos(i * 0.7 + 2);
      }
      const lx = applyLaplacian(res.laplacian, flatX);
      const ly = applyLaplacian(res.laplacian, flatY);
      expect(dot(flatY, lx)).toBeCloseTo(dot(ly, flatX), 4);
      expect(dirichletEnergy(res.laplacian, flatX)).toBeGreaterThanOrEqual(0);
    },
  );

  it('preserves heterophily (opposing threads do not collapse to identical stalks) and flags coboundary conflicts', () => {
    const d = 4;
    const u = normalize(new Float32Array([1, 0, 0, 0]));
    const v = normalize(new Float32Array([-1, 0, 0, 0]));
    const maps = buildEdgeRestrictionMaps(u, v, d, 'bundle', 'cayley');
    const edges: SheafEdge[] = [
      {
        sourceIdx: 0,
        targetIdx: 1,
        sourceKey: 't-pro',
        targetKey: 't-con',
        weight: 0.9,
        nomenclatureScore: 1,
        embeddingScore: 0,
        sharedSymbols: ['WET-198', 'src/ledger/git1.ts'],
        ...maps,
      },
    ];

    const res = diffuseSheaf([u, v], edges, {
      d,
      mapType: 'bundle',
      orthMap: 'cayley',
      addLp: true,
      addHp: true,
      steps: 2,
      stepSize: 0.35,
      nonlinear: true,
      conflictThreshold: 0.45,
    });

    // Opposing threads must remain separated (not oversmoothed into the same vector)
    expect(dot(normalize(res.diffused[0]!), normalize(res.diffused[1]!))).toBeLessThan(0);
    expect(res.tensions[0]?.conflict).toBe(true);
    expect(res.tensions[0]?.energy).toBeGreaterThan(1.5);
  });

  it('handles isolated degree-0 nodes stably with augmented normalization', () => {
    const lap = buildSheafLaplacian(2, 4, [], {
      mapType: 'bundle',
      normalised: true,
      augmented: true,
      addLp: true,
      addHp: true,
    });
    const x = new Float32Array(2 * lap.finalD).fill(1);
    const lx = applyLaplacian(lap, x);
    for (const val of lx) expect(val).toBe(0);
  });
});

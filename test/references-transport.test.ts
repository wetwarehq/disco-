import { describe, expect, it } from 'vitest';
import { dot, matMul, matVec, norm, normalize, transpose } from '../src/sheaf/orthogonal.js';
import {
  frameFromSeed,
  gaugeCovariantTransportMatrix,
  hypersphereExp,
  hypersphereLog,
  hypersphereParallelTransport,
  loopHolonomy,
  parallelTransportMatrix,
  poleLadder,
} from '../src/references/transport.js';

function closeVector(actual: Float32Array, expected: Float32Array, tolerance = 1e-5): void {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < actual.length; i += 1) {
    expect(actual[i]).toBeCloseTo(expected[i]!, Math.max(0, Math.floor(-Math.log10(tolerance))));
  }
}

describe('hypersphere reference transport', () => {
  it('round trips through exp and log', () => {
    const p = new Float32Array([1, 0, 0]);
    const v = new Float32Array([0, 0.4, -0.2]);
    closeVector(hypersphereLog(hypersphereExp(v, p), p), v);
  });

  it('closed-form transport preserves norms and inner products', () => {
    const p = new Float32Array([1, 0, 0, 0]);
    const q = normalize(new Float32Array([0.7, 0.4, 0.2, 0.1]));
    const a = new Float32Array([0, 1, 2, -1]);
    const b = new Float32Array([0, -2, 1, 0.5]);
    const atQ = hypersphereParallelTransport(a, p, q);
    const btQ = hypersphereParallelTransport(b, p, q);
    expect(norm(atQ)).toBeCloseTo(norm(a), 5);
    expect(norm(btQ)).toBeCloseTo(norm(b), 5);
    expect(dot(atQ, btQ)).toBeCloseTo(dot(a, b), 5);
  });

  it('matrix transport agrees with closed form and maps the base point', () => {
    const p = new Float32Array([1, 0, 0]);
    const q = normalize(new Float32Array([0.8, 0.6, 0]));
    const tangent = new Float32Array([0, 0, 1]);
    const matrix = parallelTransportMatrix(p, q);
    closeVector(matVec(matrix, tangent, 3), hypersphereParallelTransport(tangent, p, q));
    closeVector(matVec(matrix, p, 3), q);
  });

  it('is gauge covariant under independent frame changes at each endpoint', () => {
    const p = normalize(new Float32Array([1, 0.2, -0.1, 0.3]));
    const q = normalize(new Float32Array([0.7, -0.1, 0.4, 0.2]));
    const d = p.length;
    const gp = frameFromSeed('source', d);
    const gq = frameFromSeed('target', d);
    const hp = frameFromSeed('source-change', d);
    const hq = frameFromSeed('target-change', d);
    const before = gaugeCovariantTransportMatrix(p, q, gp, gq);
    const after = gaugeCovariantTransportMatrix(p, q, matMul(hp, gp, d), matMul(hq, gq, d));
    const expected = matMul(hq, matMul(before, transpose(hp, d), d), d);
    closeVector(after, expected, 2e-5);
  });

  it('transports finitely across an antipodal pair without changing tangent norm', () => {
    const p = new Float32Array([1, 0, 0]);
    const q = new Float32Array([-1, 0, 0]);
    const tangent = new Float32Array([0, 0.5, 0.25]);
    const moved = hypersphereParallelTransport(tangent, p, q);
    expect([...moved].every(Number.isFinite)).toBe(true);
    expect(dot(moved, q)).toBeCloseTo(0, 6);
    expect(norm(moved)).toBeCloseTo(norm(tangent), 5);
  });

  it('pole ladder approaches closed-form transport', () => {
    const p = normalize(new Float32Array([1, 0, 0]));
    const q = normalize(new Float32Array([0.9, 0.3, -0.2]));
    const tangent = new Float32Array([0, 0.35, 0.1]);
    const exact = hypersphereParallelTransport(tangent, p, q);
    const approximate = poleLadder(tangent, p, q, 16);
    expect(norm(new Float32Array(approximate.map((value, i) => value - exact[i]!)))).toBeLessThan(2e-2);
  });

  it('measures the octant triangle holonomy on S2', () => {
    const e1 = new Float32Array([1, 0, 0]);
    const e2 = new Float32Array([0, 1, 0]);
    const e3 = new Float32Array([0, 0, 1]);
    expect(loopHolonomy(e1, [e2, e3], e2).angleRad).toBeCloseTo(Math.PI / 2, 3);
  });
});

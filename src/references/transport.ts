/**
 * Gauge-covariant Riemannian parallel transport primitives aligned with `geomstats`
 * (`HypersphereMetric.parallel_transport`, `Connection.pole_ladder`, and `SO(d)` gauge frames).
 *
 * Pure TypeScript, zero external runtime dependencies, reusing `src/sheaf/orthogonal.ts`.
 */

import { createHash } from 'node:crypto';
import {
  cayleyOrthogonal,
  dot,
  identityMatrix,
  matMul,
  matVec,
  norm,
  normalize,
  skewSymmetricFromParams,
  transpose,
} from '../sheaf/orthogonal.js';

const EPS = 1e-7;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function assertSameDim(a: Float32Array, b: Float32Array, label: string): number {
  if (a.length !== b.length) {
    throw new RangeError(`${label}: dimension mismatch (${a.length} vs ${b.length})`);
  }
  if (a.length < 2) {
    throw new RangeError(`${label}: manifold dimension must be at least 2, got ${a.length}`);
  }
  return a.length;
}

/** Deterministic unit vector orthogonal to unit vector `p` (used at antipodal cut-locus). */
function deterministicOrthogonalUnit(p: Float32Array): Float32Array {
  const d = p.length;
  // Pick the standard basis vector least aligned with p for numerical stability.
  let bestIdx = 0;
  let minAbs = Math.abs(p[0]!);
  for (let i = 1; i < d; i += 1) {
    const absVal = Math.abs(p[i]!);
    if (absVal < minAbs) {
      minAbs = absVal;
      bestIdx = i;
    }
  }
  const cand = new Float32Array(d);
  cand[bestIdx] = 1;
  const proj = p[bestIdx]!;
  for (let i = 0; i < d; i += 1) {
    cand[i] = cand[i]! - proj * p[i]!;
  }
  return normalize(cand);
}

/** Projects ambient vector `v` onto the tangent space T_p S^{d-1}. */
export function projectToTangent(vector: Float32Array, basePoint: Float32Array): Float32Array {
  const d = assertSameDim(vector, basePoint, 'projectToTangent');
  const p = normalize(basePoint);
  const inner = dot(vector, p);
  const out = new Float32Array(d);
  for (let i = 0; i < d; i += 1) {
    out[i] = vector[i]! - inner * p[i]!;
  }
  return out;
}

/** Geodesic distance on S^{d-1}: arccos(clamp(<p, q>, -1, 1)). */
export function hypersphereDistance(p: Float32Array, q: Float32Array): number {
  assertSameDim(p, q, 'hypersphereDistance');
  const pn = normalize(p);
  const qn = normalize(q);
  return Math.acos(clamp(dot(pn, qn), -1, 1));
}

/**
 * Riemannian exponential map exp_p(v) on S^{d-1}:
 *   exp_p(v) = cos(||v||) p + (sin(||v||) / ||v||) v
 */
export function hypersphereExp(tangentVec: Float32Array, basePoint: Float32Array): Float32Array {
  const d = assertSameDim(tangentVec, basePoint, 'hypersphereExp');
  const p = normalize(basePoint);
  const v = projectToTangent(tangentVec, p);
  const theta = norm(v);
  if (theta < EPS) {
    const out = new Float32Array(d);
    for (let i = 0; i < d; i += 1) out[i] = p[i]! + v[i]!;
    return normalize(out);
  }
  const cosT = Math.cos(theta);
  const sinOverT = Math.sin(theta) / theta;
  const out = new Float32Array(d);
  for (let i = 0; i < d; i += 1) {
    out[i] = cosT * p[i]! + sinOverT * v[i]!;
  }
  return normalize(out);
}

/**
 * Riemannian logarithm map log_p(q) on S^{d-1} returning the initial geodesic velocity in T_p S^{d-1}.
 * At the antipodal cut-locus (p . q -> -1), returns a deterministic tangent vector of norm pi.
 */
export function hypersphereLog(point: Float32Array, basePoint: Float32Array): Float32Array {
  const d = assertSameDim(point, basePoint, 'hypersphereLog');
  const p = normalize(basePoint);
  const q = normalize(point);
  const cosT = clamp(dot(p, q), -1, 1);
  if (cosT >= 1 - EPS * EPS) {
    return new Float32Array(d);
  }
  if (cosT <= -1 + EPS * EPS) {
    const ortho = deterministicOrthogonalUnit(p);
    const out = new Float32Array(d);
    for (let i = 0; i < d; i += 1) out[i] = Math.PI * ortho[i]!;
    return out;
  }
  const theta = Math.acos(cosT);
  const sinT = Math.sin(theta);
  const scale = theta / sinT;
  const out = new Float32Array(d);
  for (let i = 0; i < d; i += 1) {
    out[i] = scale * (q[i]! - cosT * p[i]!);
  }
  return out;
}

/**
 * Closed-form Levi-Civita parallel transport of tangent vector `v in T_p S^{d-1}`
 * along the minimizing geodesic from `basePoint` (p) to `endPoint` (q).
 * Matches `geomstats.geometry.hypersphere.HypersphereMetric.parallel_transport`.
 */
export function hypersphereParallelTransport(
  tangentVec: Float32Array,
  basePoint: Float32Array,
  endPoint: Float32Array,
): Float32Array {
  const d = assertSameDim(basePoint, endPoint, 'hypersphereParallelTransport');
  assertSameDim(tangentVec, basePoint, 'hypersphereParallelTransport');
  const p = normalize(basePoint);
  const q = normalize(endPoint);
  const v = projectToTangent(tangentVec, p);

  const cosT = clamp(dot(p, q), -1, 1);
  if (cosT >= 1 - EPS * EPS) {
    return v;
  }
  // Antipodal cut-locus: transport via deterministic midpoint m perpendicular to p.
  if (cosT <= -1 + EPS * EPS) {
    const mid = deterministicOrthogonalUnit(p);
    const atMid = hypersphereParallelTransport(v, p, mid);
    return hypersphereParallelTransport(atMid, mid, q);
  }

  const logPQ = hypersphereLog(q, p);
  const theta = norm(logPQ);
  if (theta < EPS) return v;

  const u = new Float32Array(d);
  for (let i = 0; i < d; i += 1) u[i] = logPQ[i]! / theta;

  const vDotU = dot(v, u);
  const oneMinusCos = 1 - Math.cos(theta);
  const sinT = Math.sin(theta);

  const out = new Float32Array(d);
  for (let i = 0; i < d; i += 1) {
    out[i] = v[i]! - vDotU * (oneMinusCos * u[i]! + sinT * p[i]!);
  }
  return projectToTangent(out, q);
}

/**
 * Explicit d x d orthogonal parallel-transport operator P_{p -> q} in SO(d)
 * rotating `basePoint` (p) to `endPoint` (q) in span(p, q) while fixing span(p, q)^perp.
 * For every v in T_p S^{d-1}, P_{p -> q} v == hypersphereParallelTransport(v, p, q).
 */
export function parallelTransportMatrix(basePoint: Float32Array, endPoint: Float32Array): Float32Array {
  const d = assertSameDim(basePoint, endPoint, 'parallelTransportMatrix');
  const p = normalize(basePoint);
  const q = normalize(endPoint);
  const cosT = clamp(dot(p, q), -1, 1);
  if (cosT >= 1 - EPS * EPS) {
    return identityMatrix(d);
  }
  if (cosT <= -1 + EPS * EPS) {
    const mid = deterministicOrthogonalUnit(p);
    const p1 = parallelTransportMatrix(p, mid);
    const p2 = parallelTransportMatrix(mid, q);
    return matMul(p2, p1, d);
  }

  const logPQ = hypersphereLog(q, p);
  const theta = norm(logPQ);
  if (theta < EPS) return identityMatrix(d);

  const u = new Float32Array(d);
  for (let i = 0; i < d; i += 1) u[i] = logPQ[i]! / theta;

  const sinT = Math.sin(theta);
  const cosMinusOne = Math.cos(theta) - 1;
  const mat = new Float32Array(d * d);
  for (let r = 0; r < d; r += 1) {
    const pr = p[r]!;
    const ur = u[r]!;
    for (let c = 0; c < d; c += 1) {
      const pc = p[c]!;
      const uc = u[c]!;
      const eye = r === c ? 1 : 0;
      mat[r * d + c] = eye + cosMinusOne * (pr * pc + ur * uc) + sinT * (ur * pc - pr * uc);
    }
  }
  return mat;
}

/**
 * Gauge-covariant parallel transport operator under local orthogonal frames g_p, g_q in O(d):
 *   P'_{p -> q} = g_q * P_{p -> q} * g_p^T
 * Guarantees exact covariance under local gauge transformations g_x -> h_x g_x.
 */
export function gaugeCovariantTransportMatrix(
  basePoint: Float32Array,
  endPoint: Float32Array,
  sourceFrame: Float32Array,
  targetFrame: Float32Array,
): Float32Array {
  const d = assertSameDim(basePoint, endPoint, 'gaugeCovariantTransportMatrix');
  if (sourceFrame.length !== d * d || targetFrame.length !== d * d) {
    throw new RangeError(`gaugeCovariantTransportMatrix: expected ${d * d} frame entries`);
  }
  const pMat = parallelTransportMatrix(basePoint, endPoint);
  const gpT = transpose(sourceFrame, d);
  return matMul(targetFrame, matMul(pMat, gpT, d), d);
}

/**
 * Applies gauge-covariant parallel transport to a feature/tangent vector expressed in `sourceFrame`,
 * returning its transported coordinates in `targetFrame`.
 */
export function gaugeCovariantParallelTransport(
  localVector: Float32Array,
  basePoint: Float32Array,
  endPoint: Float32Array,
  sourceFrame: Float32Array,
  targetFrame: Float32Array,
): Float32Array {
  const d = assertSameDim(localVector, basePoint, 'gaugeCovariantParallelTransport');
  const op = gaugeCovariantTransportMatrix(basePoint, endPoint, sourceFrame, targetFrame);
  return matVec(op, localVector, d);
}

/**
 * Discrete Pole Ladder parallel transport (Lorenzi & Pennec 2014 / `geomstats` Connection.pole_ladder)
 * along `nSteps` geodesic subdivisions from `basePoint` to `endPoint` on S^{d-1}.
 */
export function poleLadder(
  tangentVec: Float32Array,
  basePoint: Float32Array,
  endPoint: Float32Array,
  nSteps = 4,
): Float32Array {
  const d = assertSameDim(basePoint, endPoint, 'poleLadder');
  assertSameDim(tangentVec, basePoint, 'poleLadder');
  const steps = Math.max(1, Math.trunc(nSteps));
  const p0 = normalize(basePoint);
  const pEnd = normalize(endPoint);
  let vCurr = projectToTangent(tangentVec, p0);
  const vNorm = norm(vCurr);
  if (vNorm < EPS) return new Float32Array(d);

  // Scale v small enough to stay strictly inside the injectivity radius of S^{d-1} (pi / 2).
  const alpha = Math.min(1, 0.25 / vNorm);
  const scaled = new Float32Array(d);
  for (let i = 0; i < d; i += 1) scaled[i] = vCurr[i]! * alpha;
  vCurr = scaled;

  const fullLog = hypersphereLog(pEnd, p0);
  const stepLog = new Float32Array(d);
  for (let i = 0; i < d; i += 1) stepLog[i] = fullLog[i]! / steps;

  let currPoint = p0;
  for (let step = 0; step < steps; step += 1) {
    const tNext = (step + 1) / steps;
    const tMid = (step + 0.5) / steps;
    const logNext = new Float32Array(d);
    const logMid = new Float32Array(d);
    for (let i = 0; i < d; i += 1) {
      logNext[i] = fullLog[i]! * tNext;
      logMid[i] = fullLog[i]! * tMid;
    }
    const nextPoint = hypersphereExp(logNext, p0);
    const midPoint = hypersphereExp(logMid, p0);

    // Pole ladder reflection across geodesic midpoint:
    // 1. x = exp_{currPoint}(vCurr)
    // 2. shoot from midPoint opposite to log_{midPoint}(x) -> x' = exp_{midPoint}(-log_{midPoint}(x))
    // 3. vNext = -log_{nextPoint}(x')
    const x = hypersphereExp(vCurr, currPoint);
    const logMidToX = hypersphereLog(x, midPoint);
    const negLogMidToX = new Float32Array(d);
    for (let i = 0; i < d; i += 1) negLogMidToX[i] = -logMidToX[i]!;
    const xReflected = hypersphereExp(negLogMidToX, midPoint);
    const logNextToReflected = hypersphereLog(xReflected, nextPoint);
    const vNext = new Float32Array(d);
    for (let i = 0; i < d; i += 1) vNext[i] = -logNextToReflected[i]!;

    currPoint = nextPoint;
    vCurr = projectToTangent(vNext, currPoint);
  }

  const out = new Float32Array(d);
  for (let i = 0; i < d; i += 1) out[i] = vCurr[i]! / alpha;
  return out;
}

export interface HolonomyReport {
  /** Angular holonomy in radians between original and loop-transported tangent vector. */
  angleRad: number;
  /** Cosine retention in [-1, 1] (1 = zero curvature drift). */
  cosineRetention: number;
  /** Relative norm error | ||v'|| - ||v|| | / ||v|| (0 for exact isometry). */
  normError: number;
  /** Final transported vector after closing the loop. */
  transported: Float32Array;
}

/**
 * Transports `tangentVec` around the closed geodesic polygon
 *   basePoint -> waypoints[0] -> ... -> waypoints[k-1] -> basePoint
 * and measures curvature-induced holonomy.
 */
export function loopHolonomy(
  basePoint: Float32Array,
  waypoints: readonly Float32Array[],
  tangentVec: Float32Array,
): HolonomyReport {
  const p0 = normalize(basePoint);
  const v0 = projectToTangent(tangentVec, p0);
  const origNorm = norm(v0);
  let currP = p0;
  let currV = v0;
  for (const wp of waypoints) {
    const nextP = normalize(wp);
    currV = hypersphereParallelTransport(currV, currP, nextP);
    currP = nextP;
  }
  if (waypoints.length > 0) {
    currV = hypersphereParallelTransport(currV, currP, p0);
  }
  const finalNorm = norm(currV);
  if (origNorm < EPS || finalNorm < EPS) {
    return { angleRad: 0, cosineRetention: 1, normError: 0, transported: currV };
  }
  const cosRet = clamp(dot(v0, currV) / (origNorm * finalNorm), -1, 1);
  return {
    angleRad: Math.acos(cosRet),
    cosineRetention: cosRet,
    normError: Math.abs(finalNorm - origNorm) / origNorm,
    transported: currV,
  };
}

/**
 * Deterministic local gauge frame g in SO(d) derived from a string seed via Cayley retraction
 * of a bounded skew-symmetric generator.
 */
export function frameFromSeed(seed: string, d: number): Float32Array {
  if (d <= 1) return identityMatrix(Math.max(1, d));
  const paramCount = (d * (d - 1)) / 2;
  const params = new Float32Array(paramCount);
  let chunkIndex = 0;
  let digest = createHash('sha256').update(`${seed}|${d}|0`).digest();
  let byteOffset = 0;
  for (let i = 0; i < paramCount; i += 1) {
    if (byteOffset + 2 > digest.length) {
      chunkIndex += 1;
      digest = createHash('sha256').update(`${seed}|${d}|${chunkIndex}`).digest();
      byteOffset = 0;
    }
    const u16 = digest.readUInt16BE(byteOffset);
    byteOffset += 2;
    // Map [0, 65535] -> [-0.5, 0.5] for well-conditioned Cayley rotations.
    params[i] = u16 / 65535 - 0.5;
  }
  return cayleyOrthogonal(skewSymmetricFromParams(params, d), d);
}

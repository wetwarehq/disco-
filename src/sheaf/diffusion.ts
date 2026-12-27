import {
  applyLaplacian,
  buildSheafLaplacian,
  dirichletEnergy,
  edgeCoboundaryEnergy,
  type SparseBlockLaplacian,
} from './laplacian.js';
import { alignmentSkew, buildOrthogonal, cayleyOrthogonal, dot, identityMatrix, norm, normalize } from './orthogonal.js';
import type { EdgeTension, OrthogonalMapType, SheafEdge, SheafMapType } from './types.js';

export interface DiffusionOptions {
  d: number;
  mapType: SheafMapType;
  orthMap: OrthogonalMapType;
  addLp: boolean;
  addHp: boolean;
  steps: number;
  stepSize: number;
  nonlinear: boolean;
  conflictThreshold: number;
}

export interface DiffusionResult {
  /** Diffused stalks (length numNodes, each length d). */
  diffused: Float32Array[];
  laplacian: SparseBlockLaplacian;
  initialEnergy: number;
  finalEnergy: number;
  tensions: EdgeTension[];
}

export function sigmoid(x: number): number {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

/**
 * Symmetric edge weight w_e = sigmoid(s_uv) * sigmoid(s_vu) matching EdgeWeightLearner.
 */
export function symmetricEdgeWeight(scoreUV: number, scoreVU: number): number {
  return sigmoid(scoreUV) * sigmoid(scoreVU);
}

/**
 * Analytic/online restriction map construction from a pair of thread stalks (xU, xV).
 * Replaces supervised LocalConcatSheafLearner while preserving NSD's exact algebraic families:
 * - bundle: O(d) orthogonal transport via Cayley / Householder / Euler into the edge midpoint frame
 * - diag: signed diagonal maps (+1 homophilic, -1 heterophilic per stalk axis)
 * - general: orthogonal transport modulated by per-axis coherence
 */
export function buildEdgeRestrictionMaps(
  xU: Float32Array,
  xV: Float32Array,
  d: number,
  mapType: SheafMapType,
  orthMap: OrthogonalMapType = 'cayley',
): { leftMap: Float32Array; rightMap: Float32Array } {
  const u = normalize(xU.subarray(0, d));
  const v = normalize(xV.subarray(0, d));

  if (mapType === 'diag') {
    const leftMap = new Float32Array(d);
    const rightMap = new Float32Array(d);
    for (let i = 0; i < d; i += 1) {
      leftMap[i] = 1;
      const prod = u[i]! * v[i]!;
      // Preserve heterophily: negative sign when axes oppose strongly
      rightMap[i] = prod < -0.05 ? -1 : 1;
    }
    return { leftMap, rightMap };
  }

  // Midpoint frame m = normalize(u + v) when aligned; if antipodal, keep identity vs reflection
  const cos = dot(u, v);
  if (norm(u) <= 1e-8 || norm(v) <= 1e-8) {
    return { leftMap: identityMatrix(d), rightMap: identityMatrix(d) };
  }

  const mid = new Float32Array(d);
  for (let i = 0; i < d; i += 1) mid[i] = u[i]! + v[i]!;
  const midNorm = norm(mid);

  // Use damped half-angle transport so aligned threads transport smoothly while
  // opposing threads retain measurable coboundary energy (preventing trivial zeroing).
  const transportGain = cos > 0 ? 0.35 * cos : 0.1;
  let leftMap: Float32Array;
  let rightMap: Float32Array;

  if (midNorm > 1e-6) {
    const mUnit = normalize(mid);
    const skewL = alignmentSkew(u, mUnit, transportGain);
    const skewR = alignmentSkew(v, mUnit, transportGain);
    if (orthMap === 'cayley') {
      leftMap = cayleyOrthogonal(skewL, d);
      rightMap = cayleyOrthogonal(skewR, d);
    } else {
      const lowerL = extractStrictLower(skewL, d);
      const lowerR = extractStrictLower(skewR, d);
      leftMap = buildOrthogonal(lowerL, d, orthMap);
      rightMap = buildOrthogonal(lowerR, d, orthMap);
    }
  } else {
    leftMap = identityMatrix(d);
    rightMap = identityMatrix(d);
  }

  if (mapType === 'general') {
    // Scale each output row by per-axis coherence in [0.5, 1.0]
    for (let r = 0; r < d; r += 1) {
      const coh = 0.5 + 0.5 * Math.abs(u[r]! * v[r]!);
      for (let c = 0; c < d; c += 1) {
        leftMap[r * d + c] = leftMap[r * d + c]! * coh;
        rightMap[r * d + c] = rightMap[r * d + c]! * coh;
      }
    }
  }

  return { leftMap, rightMap };
}

function extractStrictLower(m: Float32Array, d: number): Float32Array {
  const out = new Float32Array((d * (d - 1)) / 2);
  let idx = 0;
  for (let r = 1; r < d; r += 1) {
    for (let c = 0; c < r; c += 1) {
      out[idx++] = m[r * d + c]!;
    }
  }
  return out;
}

/** Appends fixed LP (mean energy) and HP (signed contrast) channels matching LaplacianBuilder. */
export function augmentStalk(stalk: Float32Array, d: number, addLp: boolean, addHp: boolean): Float32Array {
  const finalD = d + (addLp ? 1 : 0) + (addHp ? 1 : 0);
  const out = new Float32Array(finalD);
  let sum = 0;
  let alt = 0;
  for (let i = 0; i < d; i += 1) {
    const val = stalk[i] ?? 0;
    out[i] = val;
    sum += val;
    alt += i % 2 === 0 ? val : -val;
  }
  let chan = d;
  if (addLp) {
    out[chan++] = d > 0 ? sum / Math.sqrt(d) : 0;
  }
  if (addHp) {
    out[chan] = d > 0 ? alt / Math.sqrt(d) : 0;
  }
  return out;
}

/**
 * Runs T steps of discrete cellular sheaf diffusion:
 *   X(t+1) = X(t) - stepSize * Delta_F * X(t)
 * Converges monotonically toward H^0(G, F) = ker(Delta_F) (global sections) while
 * preserving heterophilic separation across threads.
 */
export function diffuseSheaf(
  stalks: Float32Array[],
  edges: SheafEdge[],
  opts: DiffusionOptions,
): DiffusionResult {
  const numNodes = stalks.length;
  const { d, mapType, orthMap, addLp, addHp, steps, stepSize, nonlinear, conflictThreshold } = opts;
  const finalD = d + (addLp ? 1 : 0) + (addHp ? 1 : 0);

  // Pack augmented stalks into flat vector x of length numNodes * finalD
  let x = new Float32Array(numNodes * finalD);
  for (let i = 0; i < numNodes; i += 1) {
    const aug = augmentStalk(stalks[i]!, d, addLp, addHp);
    x.set(aug, i * finalD);
  }

  let currentEdges = edges;
  let laplacian = buildSheafLaplacian(numNodes, d, currentEdges, {
    mapType,
    normalised: true,
    augmented: true,
    addLp,
    addHp,
  });

  const initialEnergy = dirichletEnergy(laplacian, x);
  const clampedStep = Math.max(0, Math.min(1, stepSize));

  for (let step = 0; step < steps; step += 1) {
    if (nonlinear && step > 0) {
      currentEdges = currentEdges.map((edge) => {
        const uSlice = x.subarray(edge.sourceIdx * finalD, edge.sourceIdx * finalD + d);
        const vSlice = x.subarray(edge.targetIdx * finalD, edge.targetIdx * finalD + d);
        const maps = buildEdgeRestrictionMaps(uSlice, vSlice, d, mapType, orthMap);
        return { ...edge, leftMap: maps.leftMap, rightMap: maps.rightMap };
      });
      laplacian = buildSheafLaplacian(numNodes, d, currentEdges, {
        mapType,
        normalised: true,
        augmented: true,
        addLp,
        addHp,
      });
    }

    const lx = applyLaplacian(laplacian, x);
    const next = new Float32Array(x.length);
    for (let i = 0; i < x.length; i += 1) {
      next[i] = x[i]! - clampedStep * lx[i]!;
    }
    x = next;
  }

  const finalEnergy = dirichletEnergy(laplacian, x);

  // Unpack diffused main d-dim stalks
  const diffused: Float32Array[] = [];
  for (let i = 0; i < numNodes; i += 1) {
    diffused.push(x.slice(i * finalD, i * finalD + d));
  }

  // Compute per-edge coboundary disagreement energy against the original stalks
  const tensions: EdgeTension[] = currentEdges.map((edge) => {
    const uRaw = stalks[edge.sourceIdx]!.subarray(0, d);
    const vRaw = stalks[edge.targetIdx]!.subarray(0, d);
    const hasStance = norm(uRaw) > 1e-6 && norm(vRaw) > 1e-6;
    if (!hasStance) {
      return {
        sourceKey: edge.sourceKey,
        targetKey: edge.targetKey,
        weight: edge.weight,
        energy: 0,
        sharedSymbols: edge.sharedSymbols,
        conflict: false,
      };
    }
    const uOrig = normalize(uRaw);
    const vOrig = normalize(vRaw);
    const energy = edgeCoboundaryEnergy(edge, uOrig, vOrig, d, mapType);
    // Normalize energy by w^2 so threshold is scale-invariant in [0, 4]
    const normalizedEnergy = edge.weight > 1e-6 ? energy / (edge.weight * edge.weight) : 0;
    const conflict = edge.sharedSymbols.length > 0 && normalizedEnergy >= conflictThreshold;
    return {
      sourceKey: edge.sourceKey,
      targetKey: edge.targetKey,
      weight: edge.weight,
      energy: normalizedEnergy,
      sharedSymbols: edge.sharedSymbols,
      conflict,
    };
  });

  return { diffused, laplacian, initialEnergy, finalEnergy, tensions };
}

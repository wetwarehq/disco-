import { identityMatrix, matMul, matTransposeMul, matVec, transpose } from './orthogonal.js';
import type { SheafEdge, SheafMapType } from './types.js';

export interface SparseBlockLaplacian {
  numNodes: number;
  /** Learnable / main stalk dimension d. */
  d: number;
  /** Total stalk dimension including optional fixed LP/HP channels. */
  finalD: number;
  addLp: boolean;
  addHp: boolean;
  mapType: SheafMapType;
  /** Per-node diagonal blocks: length numNodes, each finalD x finalD (row-major). */
  diagBlocks: Float32Array[];
  /** Upper-triangle off-diagonal blocks (row < col); L[col, row] = L[row, col]^T. */
  offDiagBlocks: Array<{ row: number; col: number; block: Float32Array }>;
}

export interface BuildLaplacianOptions {
  mapType: SheafMapType;
  normalised?: boolean;
  augmented?: boolean;
  addLp?: boolean;
  addHp?: boolean;
}

/**
 * Symmetric matrix power A^p via Jacobi eigenvalue decomposition for small d x d PSD matrices.
 * Assimilates lib/laplace.py `sym_matrix_pow` with zero external dependencies.
 */
export function symMatrixPow(matrix: Float32Array, d: number, power: number): Float32Array {
  const a = new Float64Array(d * d);
  for (let i = 0; i < d * d; i += 1) a[i] = matrix[i]!;
  // Symmetrize defensively
  for (let r = 0; r < d; r += 1) {
    for (let c = r + 1; c < d; c += 1) {
      const avg = 0.5 * (a[r * d + c]! + a[c * d + r]!);
      a[r * d + c] = avg;
      a[c * d + r] = avg;
    }
  }
  const v = new Float64Array(d * d);
  for (let i = 0; i < d; i += 1) v[i * d + i] = 1;

  const maxIter = 50 * d * d;
  for (let iter = 0; iter < maxIter; iter += 1) {
    let p = 0;
    let q = 1;
    let maxOff = 0;
    for (let r = 0; r < d; r += 1) {
      for (let c = r + 1; c < d; c += 1) {
        const val = Math.abs(a[r * d + c]!);
        if (val > maxOff) {
          maxOff = val;
          p = r;
          q = c;
        }
      }
    }
    if (maxOff < 1e-11) break;
    const app = a[p * d + p]!;
    const aqq = a[q * d + q]!;
    const apq = a[p * d + q]!;
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const cos = 1 / Math.sqrt(1 + t * t);
    const sin = t * cos;

    a[p * d + p] = app - t * apq;
    a[q * d + q] = aqq + t * apq;
    a[p * d + q] = 0;
    a[q * d + p] = 0;
    for (let r = 0; r < d; r += 1) {
      if (r === p || r === q) continue;
      const arp = a[r * d + p]!;
      const arq = a[r * d + q]!;
      a[r * d + p] = cos * arp - sin * arq;
      a[p * d + r] = a[r * d + p]!;
      a[r * d + q] = sin * arp + cos * arq;
      a[q * d + r] = a[r * d + q]!;
    }
    for (let r = 0; r < d; r += 1) {
      const vrp = v[r * d + p]!;
      const vrq = v[r * d + q]!;
      v[r * d + p] = cos * vrp - sin * vrq;
      v[r * d + q] = sin * vrp + cos * vrq;
    }
  }

  const eigPow = new Float64Array(d);
  let maxEig = 0;
  for (let i = 0; i < d; i += 1) maxEig = Math.max(maxEig, a[i * d + i]!);
  const tol = Math.max(1e-12, maxEig * d * 1e-12);
  for (let i = 0; i < d; i += 1) {
    const val = a[i * d + i]!;
    eigPow[i] = val > tol ? Math.pow(val, power) : 0;
  }

  const out = new Float32Array(d * d);
  for (let r = 0; r < d; r += 1) {
    for (let c = 0; c < d; c += 1) {
      let sum = 0;
      for (let k = 0; k < d; k += 1) {
        sum += v[r * d + k]! * eigPow[k]! * v[c * d + k]!;
      }
      out[r * d + c] = sum;
    }
  }
  return out;
}

/**
 * Builds the (normalised) sparse block cellular sheaf Laplacian L_F = delta^T delta
 * and optional augmented normalisation Delta_F = D*^{-1/2} L_F D*^{-1/2} (D* = D + I).
 *
 * Assimilates DiagLaplacianBuilder, NormConnectionLaplacianBuilder, GeneralLaplacianBuilder,
 * and append_fixed_maps (add_lp / add_hp) from twitter-research/neural-sheaf-diffusion.
 */
export function buildSheafLaplacian(
  numNodes: number,
  d: number,
  edges: SheafEdge[],
  opts: BuildLaplacianOptions,
): SparseBlockLaplacian {
  const normalised = opts.normalised ?? true;
  const augmented = opts.augmented ?? true;
  const addLp = opts.addLp ?? false;
  const addHp = opts.addHp ?? false;
  const finalD = d + (addLp ? 1 : 0) + (addHp ? 1 : 0);

  // Accumulate unnormalised diagonal blocks (d x d) and weighted degrees for LP/HP + bundle
  const rawDiag: Float32Array[] = Array.from({ length: numNodes }, () => new Float32Array(d * d));
  const degSq = new Float64Array(numNodes);
  const rawOffDiag: Array<{ row: number; col: number; block: Float32Array; weightSq: number }> = [];

  for (const edge of edges) {
    const u = edge.sourceIdx;
    const v = edge.targetIdx;
    if (u === v || u < 0 || v < 0 || u >= numNodes || v >= numNodes) continue;
    const w = edge.weight;
    const wSq = w * w;
    degSq[u] = degSq[u]! + wSq;
    degSq[v] = degSq[v]! + wSq;

    // Canonicalize so row < col; swap maps accordingly
    const swap = u > v;
    const row = swap ? v : u;
    const col = swap ? u : v;
    const fRow = swap ? edge.rightMap : edge.leftMap;
    const fCol = swap ? edge.leftMap : edge.rightMap;

    const dRow = rawDiag[row]!;
    const dCol = rawDiag[col]!;
    let offBlock: Float32Array;

    if (opts.mapType === 'diag') {
      offBlock = new Float32Array(d * d);
      for (let i = 0; i < d; i += 1) {
        const lr = w * fRow[i]!;
        const lc = w * fCol[i]!;
        dRow[i * d + i] = dRow[i * d + i]! + lr * lr;
        dCol[i * d + i] = dCol[i * d + i]! + lc * lc;
        offBlock[i * d + i] = -(lr * lc);
      }
    } else if (opts.mapType === 'bundle') {
      // Orthogonal Q^T Q = I_d collapses diagonal block to w^2 * I_d
      for (let i = 0; i < d; i += 1) {
        dRow[i * d + i] = dRow[i * d + i]! + wSq;
        dCol[i * d + i] = dCol[i * d + i]! + wSq;
      }
      const transport = matTransposeMul(fRow, fCol, d);
      offBlock = new Float32Array(d * d);
      for (let i = 0; i < d * d; i += 1) offBlock[i] = -wSq * transport[i]!;
    } else {
      // General d x d restriction maps
      const fRowT_fRow = matTransposeMul(fRow, fRow, d);
      const fColT_fCol = matTransposeMul(fCol, fCol, d);
      const fRowT_fCol = matTransposeMul(fRow, fCol, d);
      for (let i = 0; i < d * d; i += 1) {
        dRow[i] = dRow[i]! + wSq * fRowT_fRow[i]!;
        dCol[i] = dCol[i]! + wSq * fColT_fCol[i]!;
      }
      offBlock = new Float32Array(d * d);
      for (let i = 0; i < d * d; i += 1) offBlock[i] = -wSq * fRowT_fCol[i]!;
    }

    rawOffDiag.push({ row, col, block: offBlock, weightSq: wSq });
  }

  // Compute D*^{-1/2} normalisation factors for each node's main d x d block
  const normFactors: Float32Array[] = [];
  if (normalised) {
    for (let i = 0; i < numNodes; i += 1) {
      if (opts.mapType === 'bundle') {
        const val = augmented ? Math.pow(degSq[i]! + 1, -0.5) : degSq[i]! > 0 ? Math.pow(degSq[i]!, -0.5) : 0;
        const m = new Float32Array(d * d);
        for (let k = 0; k < d; k += 1) m[k * d + k] = val;
        normFactors.push(m);
      } else if (opts.mapType === 'diag') {
        const m = new Float32Array(d * d);
        const diag = rawDiag[i]!;
        for (let k = 0; k < d; k += 1) {
          const dv = diag[k * d + k]!;
          m[k * d + k] = augmented ? Math.pow(dv + 1, -0.5) : dv > 0 ? Math.pow(dv, -0.5) : 0;
        }
        normFactors.push(m);
      } else {
        const base = rawDiag[i]!.slice();
        if (augmented) {
          for (let k = 0; k < d; k += 1) base[k * d + k] = base[k * d + k]! + 1;
        }
        normFactors.push(symMatrixPow(base, d, -0.5));
      }
    }
  } else {
    for (let i = 0; i < numNodes; i += 1) normFactors.push(identityMatrix(d));
  }

  // Helper for fixed LP / HP scalar normalisation
  const fixedScale = (i: number): number => {
    if (!normalised) return 1;
    const dv = degSq[i]!;
    return augmented ? Math.pow(dv + 1, -0.5) : dv > 0 ? Math.pow(dv, -0.5) : 0;
  };

  // Assemble finalD x finalD diagonal blocks
  const diagBlocks: Float32Array[] = [];
  for (let i = 0; i < numNodes; i += 1) {
    const out = new Float32Array(finalD * finalD);
    const normDiag = normalised
      ? matMul(matMul(normFactors[i]!, rawDiag[i]!, d), normFactors[i]!, d)
      : rawDiag[i]!;
    for (let r = 0; r < d; r += 1) {
      for (let c = 0; c < d; c += 1) {
        out[r * finalD + c] = normDiag[r * d + c]!;
      }
    }
    const s = fixedScale(i);
    const fixedDiagVal = s * s * degSq[i]!;
    let chan = d;
    if (addLp) {
      out[chan * finalD + chan] = fixedDiagVal;
      chan += 1;
    }
    if (addHp) {
      out[chan * finalD + chan] = fixedDiagVal;
    }
    diagBlocks.push(out);
  }

  // Assemble finalD x finalD off-diagonal blocks (coalescing parallel edges if any)
  const edgeMap = new Map<string, { row: number; col: number; block: Float32Array }>();
  for (const item of rawOffDiag) {
    const key = `${item.row}:${item.col}`;
    let entry = edgeMap.get(key);
    if (!entry) {
      entry = { row: item.row, col: item.col, block: new Float32Array(finalD * finalD) };
      edgeMap.set(key, entry);
    }
    const normOff = normalised
      ? matMul(matMul(normFactors[item.row]!, item.block, d), normFactors[item.col]!, d)
      : item.block;
    for (let r = 0; r < d; r += 1) {
      for (let c = 0; c < d; c += 1) {
        entry.block[r * finalD + c] = entry.block[r * finalD + c]! + normOff[r * d + c]!;
      }
    }
    const fixedWeight = fixedScale(item.row) * item.weightSq * fixedScale(item.col);
    let chan = d;
    if (addLp) {
      // Low-pass (+1, +1) restriction => off-diagonal -w^2
      entry.block[chan * finalD + chan] = entry.block[chan * finalD + chan]! - fixedWeight;
      chan += 1;
    }
    if (addHp) {
      // High-pass (+1, -1) restriction => off-diagonal +w^2
      entry.block[chan * finalD + chan] = entry.block[chan * finalD + chan]! + fixedWeight;
    }
  }

  return {
    numNodes,
    d,
    finalD,
    addLp,
    addHp,
    mapType: opts.mapType,
    diagBlocks,
    offDiagBlocks: [...edgeMap.values()],
  };
}

/** Computes y = L_F * x for flat node-stalk vector x of length numNodes * finalD. */
export function applyLaplacian(lap: SparseBlockLaplacian, x: Float32Array): Float32Array {
  const { numNodes, finalD, diagBlocks, offDiagBlocks } = lap;
  const out = new Float32Array(numNodes * finalD);

  for (let i = 0; i < numNodes; i += 1) {
    const prod = matVec(diagBlocks[i]!, x, finalD, i * finalD);
    const base = i * finalD;
    for (let k = 0; k < finalD; k += 1) out[base + k] = prod[k]!;
  }

  for (const { row, col, block } of offDiagBlocks) {
    // Upper block L[row, col] * x_col
    const upper = matVec(block, x, finalD, col * finalD);
    const rowBase = row * finalD;
    for (let k = 0; k < finalD; k += 1) out[rowBase + k] = out[rowBase + k]! + upper[k]!;

    // Symmetric lower block L[row, col]^T * x_row
    const blockT = transpose(block, finalD);
    const lower = matVec(blockT, x, finalD, row * finalD);
    const colBase = col * finalD;
    for (let k = 0; k < finalD; k += 1) out[colBase + k] = out[colBase + k]! + lower[k]!;
  }

  return out;
}

/** Computes the global Dirichlet energy E_F(x) = x^T L_F x >= 0 (lib/laplace.py). */
export function dirichletEnergy(lap: SparseBlockLaplacian, x: Float32Array): number {
  const lx = applyLaplacian(lap, x);
  let sum = 0;
  for (let i = 0; i < x.length; i += 1) sum += x[i]! * lx[i]!;
  return Math.max(0, sum);
}

/**
 * Computes per-edge coboundary disagreement energy ||w (F_{u<=e} x_u - F_{v<=e} x_v)||^2.
 */
export function edgeCoboundaryEnergy(
  edge: Pick<SheafEdge, 'weight' | 'leftMap' | 'rightMap'>,
  xSource: Float32Array,
  xTarget: Float32Array,
  d: number,
  mapType: SheafMapType,
): number {
  let sumSq = 0;
  if (mapType === 'diag') {
    for (let i = 0; i < d; i += 1) {
      const diff = edge.leftMap[i]! * xSource[i]! - edge.rightMap[i]! * xTarget[i]!;
      sumSq += diff * diff;
    }
  } else {
    const lu = matVec(edge.leftMap, xSource, d);
    const rv = matVec(edge.rightMap, xTarget, d);
    for (let i = 0; i < d; i += 1) {
      const diff = lu[i]! - rv[i]!;
      sumSq += diff * diff;
    }
  }
  return edge.weight * edge.weight * sumSq;
}

import type { OrthogonalMapType } from './types.js';

export function identityMatrix(d: number): Float32Array {
  const out = new Float32Array(d * d);
  for (let i = 0; i < d; i += 1) out[i * d + i] = 1;
  return out;
}

export function transpose(a: Float32Array, d: number): Float32Array {
  const out = new Float32Array(d * d);
  for (let r = 0; r < d; r += 1) {
    for (let c = 0; c < d; c += 1) {
      out[c * d + r] = a[r * d + c]!;
    }
  }
  return out;
}

export function matMul(a: Float32Array, b: Float32Array, d: number): Float32Array {
  const out = new Float32Array(d * d);
  for (let r = 0; r < d; r += 1) {
    const rOff = r * d;
    for (let k = 0; k < d; k += 1) {
      const aik = a[rOff + k]!;
      if (aik === 0) continue;
      const kOff = k * d;
      for (let c = 0; c < d; c += 1) {
        out[rOff + c] = out[rOff + c]! + aik * b[kOff + c]!;
      }
    }
  }
  return out;
}

/** Computes A^T * B for d x d row-major matrices. */
export function matTransposeMul(a: Float32Array, b: Float32Array, d: number): Float32Array {
  const out = new Float32Array(d * d);
  for (let k = 0; k < d; k += 1) {
    const kOff = k * d;
    for (let r = 0; r < d; r += 1) {
      const akr = a[kOff + r]!;
      if (akr === 0) continue;
      const rOff = r * d;
      for (let c = 0; c < d; c += 1) {
        out[rOff + c] = out[rOff + c]! + akr * b[kOff + c]!;
      }
    }
  }
  return out;
}

export function matVec(a: Float32Array, x: Float32Array, d: number, xOffset = 0): Float32Array {
  const out = new Float32Array(d);
  for (let r = 0; r < d; r += 1) {
    const rOff = r * d;
    let sum = 0;
    for (let c = 0; c < d; c += 1) {
      sum += a[rOff + c]! * x[xOffset + c]!;
    }
    out[r] = sum;
  }
  return out;
}

export function dot(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += a[i]! * b[i]!;
  return sum;
}

export function norm(a: Float32Array): number {
  return Math.sqrt(dot(a, a));
}

export function normalize(a: Float32Array): Float32Array {
  const n = norm(a);
  const out = new Float32Array(a.length);
  if (n <= 1e-12) return out;
  for (let i = 0; i < a.length; i += 1) out[i] = a[i]! / n;
  return out;
}

/**
 * Builds a d x d skew-symmetric matrix A = L - L^T from strictly lower-triangular
 * parameters (length d*(d-1)/2). Matches models/orthogonal.py.
 */
export function skewSymmetricFromParams(params: Float32Array, d: number): Float32Array {
  const expected = (d * (d - 1)) / 2;
  if (params.length < expected) {
    throw new RangeError(`Expected at least ${expected} skew parameters for d=${d}, got ${params.length}`);
  }
  const a = new Float32Array(d * d);
  let idx = 0;
  for (let r = 1; r < d; r += 1) {
    for (let c = 0; c < r; c += 1) {
      const val = params[idx++]!;
      a[r * d + c] = val;
      a[c * d + r] = -val;
    }
  }
  return a;
}

/**
 * Solves M * X = B for d x d matrices M, B using Gaussian elimination with partial pivoting.
 */
function solveMatrixSystem(m: Float32Array, b: Float32Array, d: number): Float32Array {
  const aug = new Float64Array(d * 2 * d);
  for (let r = 0; r < d; r += 1) {
    for (let c = 0; c < d; c += 1) {
      aug[r * 2 * d + c] = m[r * d + c]!;
      aug[r * 2 * d + d + c] = b[r * d + c]!;
    }
  }
  for (let col = 0; col < d; col += 1) {
    let pivotRow = col;
    let pivotVal = Math.abs(aug[col * 2 * d + col]!);
    for (let r = col + 1; r < d; r += 1) {
      const candidate = Math.abs(aug[r * 2 * d + col]!);
      if (candidate > pivotVal) {
        pivotVal = candidate;
        pivotRow = r;
      }
    }
    if (pivotVal < 1e-12) return identityMatrix(d);
    if (pivotRow !== col) {
      for (let c = col; c < 2 * d; c += 1) {
        const tmp = aug[col * 2 * d + c]!;
        aug[col * 2 * d + c] = aug[pivotRow * 2 * d + c]!;
        aug[pivotRow * 2 * d + c] = tmp;
      }
    }
    const diag = aug[col * 2 * d + col]!;
    for (let c = col; c < 2 * d; c += 1) {
      aug[col * 2 * d + c] = aug[col * 2 * d + c]! / diag;
    }
    for (let r = 0; r < d; r += 1) {
      if (r === col) continue;
      const factor = aug[r * 2 * d + col]!;
      if (factor === 0) continue;
      for (let c = col; c < 2 * d; c += 1) {
        aug[r * 2 * d + c] = aug[r * 2 * d + c]! - factor * aug[col * 2 * d + c]!;
      }
    }
  }
  const out = new Float32Array(d * d);
  for (let r = 0; r < d; r += 1) {
    for (let c = 0; c < d; c += 1) {
      out[r * d + c] = aug[r * 2 * d + d + c]!;
    }
  }
  return out;
}

/**
 * Cayley retraction: Q = (I - A/2)^{-1} (I + A/2) for skew-symmetric A.
 * Because eigenvalues of A are purely imaginary, (I - A/2) is always invertible
 * and Q is guaranteed orthogonal (Q^T Q = I_d, det(Q) = +1).
 */
export function cayleyOrthogonal(skew: Float32Array, d: number): Float32Array {
  const lhs = new Float32Array(d * d);
  const rhs = new Float32Array(d * d);
  for (let r = 0; r < d; r += 1) {
    for (let c = 0; c < d; c += 1) {
      const idx = r * d + c;
      const halfA = 0.5 * skew[idx]!;
      const eye = r === c ? 1 : 0;
      lhs[idx] = eye - halfA;
      rhs[idx] = eye + halfA;
    }
  }
  return solveMatrixSystem(lhs, rhs, d);
}

/**
 * Product of (d - 1) Householder reflectors parameterized by strictly lower-triangular
 * entries (length d*(d-1)/2). Guarantees Q^T Q = I_d.
 */
export function householderOrthogonal(params: Float32Array, d: number): Float32Array {
  const expected = (d * (d - 1)) / 2;
  if (params.length < expected) {
    throw new RangeError(`Expected at least ${expected} householder parameters for d=${d}, got ${params.length}`);
  }
  const q = identityMatrix(d);
  let idx = 0;
  // Store strictly lower-triangular column vectors v_col
  const lower = new Float32Array(d * d);
  for (let r = 1; r < d; r += 1) {
    for (let c = 0; c < r; c += 1) {
      lower[r * d + c] = params[idx++]!;
    }
  }
  for (let col = 0; col < d - 1; col += 1) {
    const v = new Float32Array(d);
    v[col] = 1;
    let normSq = 1;
    for (let r = col + 1; r < d; r += 1) {
      const val = lower[r * d + col]!;
      v[r] = val;
      normSq += val * val;
    }
    const beta = 2 / normSq;
    // Left-multiply Q <- (I - beta v v^T) Q
    for (let c = 0; c < d; c += 1) {
      let dotCol = 0;
      for (let r = col; r < d; r += 1) dotCol += v[r]! * q[r * d + c]!;
      const scale = beta * dotCol;
      for (let r = col; r < d; r += 1) q[r * d + c] = q[r * d + c]! - scale * v[r]!;
    }
  }
  return q;
}

/** 2D or 3D Euler rotation matrix matching models/orthogonal.py. */
export function eulerRotation(params: Float32Array, d: number): Float32Array {
  if (d === 2) {
    const theta = (params[0] ?? 0) * 2 * Math.PI;
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    return new Float32Array([c, -s, s, c]);
  }
  if (d === 3) {
    const a = (params[0] ?? 0) * 2 * Math.PI;
    const b = (params[1] ?? 0) * 2 * Math.PI;
    const g = (params[2] ?? 0) * 2 * Math.PI;
    const ca = Math.cos(a), sa = Math.sin(a);
    const cb = Math.cos(b), sb = Math.sin(b);
    const cg = Math.cos(g), sg = Math.sin(g);
    return new Float32Array([
      ca * cb, ca * sb * sg - sa * cg, ca * sb * cg + sa * sg,
      sa * cb, sa * sb * sg + ca * cg, sa * sb * cg - ca * sg,
      -sb, cb * sg, cb * cg,
    ]);
  }
  throw new RangeError(`Euler rotations require d=2 or d=3, got d=${d}`);
}

/**
 * Builds an orthogonal d x d matrix Q in O(d) from flat parameters.
 * Falls back to Cayley when euler is requested with d > 3.
 */
export function buildOrthogonal(params: Float32Array, d: number, method: OrthogonalMapType = 'cayley'): Float32Array {
  if (d <= 1) return new Float32Array([1]);
  if (method === 'euler' && (d === 2 || d === 3)) return eulerRotation(params, d);
  if (method === 'householder') return householderOrthogonal(params, d);
  return cayleyOrthogonal(skewSymmetricFromParams(params, d), d);
}

/**
 * Analytic rank-2 skew-symmetric generator A = scale * (v u^T - u v^T) for unit vectors u, v.
 * Applying cayleyOrthogonal(A, d) produces the minimal-geodesic orthogonal transport
 * rotating u toward v in span(u, v) while fixing its orthogonal complement.
 */
export function alignmentSkew(u: Float32Array, v: Float32Array, scale = 0.5): Float32Array {
  const d = u.length;
  const un = normalize(u);
  const vn = normalize(v);
  const a = new Float32Array(d * d);
  for (let r = 0; r < d; r += 1) {
    for (let c = r + 1; c < d; c += 1) {
      const val = scale * (vn[r]! * un[c]! - un[r]! * vn[c]!);
      a[r * d + c] = val;
      a[c * d + r] = -val;
    }
  }
  return a;
}

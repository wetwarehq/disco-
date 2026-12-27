import { normalize } from '../sheaf/orthogonal.js';

export interface OpenRouterEmbeddingOptions {
  apiKey: string;
  model: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Zero-dependency OpenRouter /api/v1/embeddings client returning an L2-normalized Float32Array.
 */
export async function openRouterEmbed(
  input: string,
  options: OpenRouterEmbeddingOptions,
): Promise<Float32Array> {
  const trimmed = input.trim();
  if (!trimmed) throw new Error('Empty embedding input');
  const response = await (options.fetchFn ?? fetch)('https://openrouter.ai/api/v1/embeddings', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${options.apiKey}`,
    },
    body: JSON.stringify({
      model: options.model,
      input: trimmed.slice(0, 8000),
    }),
    signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`OpenRouter embeddings ${response.status}`);
  const payload = (await response.json()) as {
    data?: Array<{ embedding?: number[] }>;
  };
  const raw = payload.data?.[0]?.embedding;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('OpenRouter embeddings returned empty vector');
  }
  const vec = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const val = raw[i];
    vec[i] = typeof val === 'number' && Number.isFinite(val) ? val : 0;
  }
  return normalize(vec);
}

/**
 * Deterministic Rademacher / Johnson-Lindenstrauss projection from high-dim embedding R^D
 * into compact stalk space R^d (preserves pairwise inner products in expectation).
 */
export function projectEmbeddingToStalk(embedding: Float32Array, d: number): Float32Array {
  if (d <= 0) return new Float32Array(0);
  if (embedding.length === d) return normalize(embedding);
  const out = new Float32Array(d);
  const dim = embedding.length;
  // Deterministic SplitMix32 seed per (dim, d)
  let state = (dim * 2654435761 + d * 40503) >>> 0;
  const nextSign = (): number => {
    state = (state + 0x9e3779b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    z = (z ^ (z >>> 16)) >>> 0;
    return (z & 1) === 0 ? 1 : -1;
  };
  const scale = 1 / Math.sqrt(d);
  for (let row = 0; row < d; row += 1) {
    let sum = 0;
    for (let col = 0; col < dim; col += 1) {
      sum += nextSign() * embedding[col]!;
    }
    out[row] = sum * scale;
  }
  return normalize(out);
}

/**
 * Offline fallback stalk vector from masked prose (signed feature hashing into R^d).
 * Used when OPENROUTER_API_KEY is absent or embeddings fail; never sees nomenclature tokens.
 */
export function deterministicTextStalk(maskedProse: string, d: number): Float32Array {
  const out = new Float32Array(d);
  if (d <= 0) return out;
  const tokens = maskedProse
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);
  if (tokens.length === 0) return out;
  for (const token of tokens) {
    let h = 2166136261;
    for (let i = 0; i < token.length; i += 1) {
      h ^= token.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    const bucket = h % d;
    const sign = ((h >>> 16) & 1) === 0 ? 1 : -1;
    out[bucket] = out[bucket]! + sign;
  }
  return normalize(out);
}

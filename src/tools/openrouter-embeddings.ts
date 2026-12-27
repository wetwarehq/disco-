export const DEFAULT_EMBEDDING_MODEL = 'openai/text-embedding-3-small';

export interface OpenRouterEmbedOptions {
  apiKey: string;
  model?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export function normalizeVector(values: ArrayLike<number>): Float32Array {
  const out = new Float32Array(values.length);
  let sumSq = 0;
  for (let i = 0; i < values.length; i += 1) {
    const v = Number(values[i] ?? 0);
    if (!Number.isFinite(v)) continue;
    out[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 0) {
    for (let i = 0; i < out.length; i += 1) out[i] = out[i]! / norm;
  }
  return out;
}

export function cosineSimilarity(left: Float32Array, right: Float32Array): number {
  if (left.length === 0 || left.length !== right.length) return 0;
  let dot = 0;
  let leftSq = 0;
  let rightSq = 0;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    dot += a * b;
    leftSq += a * a;
    rightSq += b * b;
  }
  const denom = Math.sqrt(leftSq) * Math.sqrt(rightSq);
  if (denom === 0) return 0;
  return Math.max(-1, Math.min(1, dot / denom));
}

export function encodeFloat32(vector: Float32Array): Buffer {
  const buf = Buffer.allocUnsafe(vector.length * 4);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i < vector.length; i += 1) {
    view.setFloat32(i * 4, vector[i]!, true);
  }
  return buf;
}

export function decodeFloat32(bytes: Uint8Array): Float32Array {
  if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) return new Float32Array(0);
  const count = bytes.byteLength / 4;
  const out = new Float32Array(count);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < count; i += 1) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}

export async function openRouterEmbed(
  input: string | string[],
  options: OpenRouterEmbedOptions,
): Promise<Float32Array[]> {
  const inputs = Array.isArray(input) ? input : [input];
  if (inputs.length === 0) return [];
  const response = await (options.fetchFn ?? fetch)('https://openrouter.ai/api/v1/embeddings', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${options.apiKey}`,
    },
    body: JSON.stringify({
      model: options.model ?? DEFAULT_EMBEDDING_MODEL,
      input: inputs.length === 1 ? inputs[0] : inputs,
    }),
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
  });
  if (!response.ok) throw new Error(`OpenRouter embeddings ${response.status}`);
  const payload = (await response.json()) as {
    data?: { embedding?: unknown; index?: number }[];
  };
  if (!Array.isArray(payload.data) || payload.data.length !== inputs.length) {
    throw new Error('OpenRouter embeddings response length mismatch');
  }
  const ordered = [...payload.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  return ordered.map((item) => {
    if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
      throw new Error('OpenRouter embeddings returned empty vector');
    }
    return normalizeVector(item.embedding as number[]);
  });
}

import { blake3 } from '../ledger/blake3.js';
import type { Digest, Edge, Ref, Vertex } from '../ledger/git1.js';
import { openRouterChat } from '../tools/openrouter-chat.js';
import {
  buildMemoryDah,
  createEmptyMemoryDah,
  makeHyperedge,
  makeMemoryVertex,
  memoryClaimIdentity,
  normalizeNamespace,
  projectMemories,
  refFromHex,
  vertexRef,
} from './dah.js';
import {
  DEFAULT_BUCKETS,
  type DocumentPayload,
  type MemoryDahState,
  type MemoryKind,
  type MemoryPayload,
  type MemoryVertexPayload,
  type MemoryView,
} from './types.js';

export interface DreamSourceDoc {
  vidHex: string;
  rank: number;
  payload: DocumentPayload;
}

export interface ExtractedMemoryDraft {
  memory: string;
  memoryKind: MemoryKind;
  isStatic: boolean;
  isInference?: boolean;
  buckets?: string[];
  forgetAfter?: string | null;
  updates?: string[];
  extends?: string[];
  derives?: string[];
}

export interface DreamExtractorOptions {
  apiKey?: string;
  model?: string;
  buckets?: Record<string, string>;
  fetchFn?: typeof fetch;
  now?: string;
}

export function chunkText(text: string, maxChars = 900, overlapChars = 120): string[] {
  const cleaned = text.replace(/\r\n/g, '\n').trim();
  if (!cleaned) return [];
  if (cleaned.length <= maxChars) return [cleaned];

  const chunks: string[] = [];
  let start = 0;
  while (start < cleaned.length) {
    let end = Math.min(start + maxChars, cleaned.length);
    if (end < cleaned.length) {
      const paraBreak = cleaned.lastIndexOf('\n\n', end);
      const lineBreak = cleaned.lastIndexOf('\n', end);
      const spaceBreak = cleaned.lastIndexOf(' ', end);
      const minBreak = start + Math.floor(maxChars * 0.5);
      if (paraBreak >= minBreak) end = paraBreak;
      else if (lineBreak >= minBreak) end = lineBreak;
      else if (spaceBreak >= minBreak) end = spaceBreak;
    }
    const piece = cleaned.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= cleaned.length) break;
    start = Math.max(end - overlapChars, start + 1);
  }
  return chunks;
}

const PREF_RE = /\b(prefer|prefers|always|never|format|table|markdown|call me|use\s+\w+|favorite|favourite|dislike|hate|love)\b/i;
const NOISE_RE = /^(hi|hello|hey|ok|okay|thanks|thank you|thx|ty|lol|lmao|yes|no|yep|nope|go|sure|cool|nice)[.!?\s]*$/i;

/**
 * Deterministic zero-LLM fallback extractor used when no OpenRouter key is configured
 * or when LLM extraction fails. Extracts concise factual/preference statements.
 */
export function extractMemoriesFallback(docs: DreamSourceDoc[]): ExtractedMemoryDraft[] {
  const seen = new Set<string>();
  const drafts: ExtractedMemoryDraft[] = [];

  for (const doc of docs) {
    const lines = doc.payload.content
      .split(/\n+/)
      .map((line) => line.replace(/^[-*•]\s+/, '').trim())
      .filter((line) => line.length >= 12 && line.length <= 400 && !NOISE_RE.test(line));

    for (const line of lines) {
      const key = line.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const isPref = PREF_RE.test(line);
      drafts.push({
        memory: line,
        memoryKind: isPref ? 'preference' : 'fact',
        isStatic: isPref,
        isInference: false,
        buckets: isPref ? ['preferences'] : [],
      });
      if (drafts.length >= 12) return drafts;
    }
  }
  return drafts;
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

function validMemoryKind(value: unknown): MemoryKind {
  return value === 'preference' || value === 'episode' ? value : 'fact';
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((s) => s.trim());
}

export async function extractMemoriesWithLlm(
  docs: DreamSourceDoc[],
  existing: MemoryView[],
  opts: DreamExtractorOptions,
): Promise<ExtractedMemoryDraft[]> {
  if (!opts.apiKey || !opts.model) {
    return extractMemoriesFallback(docs);
  }

  const bucketDefs = { ...DEFAULT_BUCKETS, ...(opts.buckets ?? {}) };
  const bucketLines = Object.entries(bucketDefs)
    .map(([name, desc]) => `- ${name}: ${desc}`)
    .join('\n');

  const existingLines = existing
    .slice(0, 40)
    .map((m) => `- [${m.vid.slice(0, 12)}] (${m.isStatic ? 'static' : 'dynamic'}, ${m.memoryKind}) ${m.memory}`)
    .join('\n');

  const docLines = docs
    .map((d, i) => `### Document ${i + 1} (${d.payload.docId})\n${d.payload.content.slice(0, 4000)}`)
    .join('\n\n');

  const systemPrompt = `You are a memory graph extraction engine.
Extract atomic, self-contained memories (facts, preferences, or episodes) from the new documents.
Skip casual greetings, filler, and transient noise.
Return ONLY valid JSON of the form:
{
  "memories": [
    {
      "memory": "concise self-contained statement",
      "memoryKind": "fact" | "preference" | "episode",
      "isStatic": true | false,
      "isInference": false,
      "buckets": ["preferences"],
      "forgetAfter": null,
      "updates": ["existing_vid_prefix"],
      "extends": ["existing_vid_prefix"],
      "derives": ["existing_vid_prefix_1", "existing_vid_prefix_2"]
    }
  ]
}
Rules:
- "isStatic": true for durable identity, preferences, roles, architecture decisions; false for temporary tasks/episodes.
- "updates": list existing memory IDs that this new fact contradicts or supersedes.
- "extends": list existing memory IDs that this new fact elaborates without invalidating.
- "derives": list 2+ existing memory IDs if this is a higher-order inference synthesized from them (set "isInference": true).
- "forgetAfter": ISO-8601 timestamp ONLY for time-bounded facts ("meeting tomorrow"), else null.
- Available buckets:\n${bucketLines}`;

  const userPrompt = `Current date: ${opts.now ?? new Date().toISOString()}

Existing active memories:
${existingLines || '(none)'}

New documents to dream:
${docLines}`;

  try {
    const raw = await openRouterChat(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      {
        apiKey: opts.apiKey,
        model: opts.model.replace(/^openrouter\//, ''),
        fetchFn: opts.fetchFn,
        temperature: 0.1,
        maxTokens: 1600,
        emptyResponseMessage: 'memory dream returned empty response',
      },
    );
    const parsed = JSON.parse(stripJsonFences(raw)) as { memories?: unknown };
    if (!Array.isArray(parsed.memories)) return [];
    const out: ExtractedMemoryDraft[] = [];
    for (const item of parsed.memories) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const memory = typeof obj.memory === 'string' ? obj.memory.trim() : '';
      if (!memory) continue;
      const forgetAfter =
        typeof obj.forgetAfter === 'string' && Number.isFinite(Date.parse(obj.forgetAfter)) ? obj.forgetAfter : null;
      out.push({
        memory,
        memoryKind: validMemoryKind(obj.memoryKind),
        isStatic: Boolean(obj.isStatic),
        isInference: Boolean(obj.isInference),
        buckets: stringList(obj.buckets),
        forgetAfter,
        updates: stringList(obj.updates),
        extends: stringList(obj.extends),
        derives: stringList(obj.derives),
      });
    }
    return out;
  } catch {
    return extractMemoriesFallback(docs);
  }
}

function resolveMemoryRef(
  token: string,
  byVid: Map<string, MemoryView>,
): Ref | null {
  const cleaned = token.trim().toLowerCase();
  if (!cleaned) return null;
  const exact = byVid.get(cleaned);
  if (exact) return refFromHex(exact.vid, exact.rank);
  if (cleaned.length < 8) return null;
  let matched: MemoryView | null = null;
  for (const [key, view] of byVid.entries()) {
    if (key.startsWith(cleaned)) {
      if (matched) return null; // ambiguous prefix
      matched = view;
    }
  }
  return matched ? refFromHex(matched.vid, matched.rank) : null;
}

/**
 * Compile extracted memory drafts into a validated `join-semilattice::DAH` delta `Δ`
 * containing all new Memory vertices and `source`/`updates`/`extends`/`derives` hyperedges.
 */
export function buildDreamDelta(
  namespace: string,
  currentState: MemoryDahState,
  docs: DreamSourceDoc[],
  drafts: ExtractedMemoryDraft[],
  opts: { now?: string; digest?: Digest } = {},
): MemoryDahState {
  const digest = opts.digest ?? blake3;
  const ns = normalizeNamespace(namespace);
  const nowIso = opts.now ?? new Date().toISOString();
  if (docs.length === 0 || drafts.length === 0) return createEmptyMemoryDah(digest);

  const existingViews = projectMemories(currentState, {
    includeForgotten: false,
    includeSuperseded: false,
    digest,
  });
  const byVid = new Map(existingViews.map((m) => [m.vid, m]));
  const seen = new Set(existingViews.filter((m) => m.namespace === ns).map((m) => memoryClaimIdentity(m.memory)));

  // Include referenced existing vertices in the delta so the delta itself is a valid self-contained DAH.
  const vertexByVid = new Map<string, { vertex: Vertex; payload: MemoryVertexPayload }>();
  const addExistingVertex = (vidHex: string) => {
    if (vertexByVid.has(vidHex)) return;
    const payload = currentState.payloads.get(vidHex);
    if (!payload) return;
    for (const v of currentState.graph.vertices) {
      const ref = vertexRef(v, digest);
      if (Buffer.from(ref.vid).toString('hex') === vidHex) {
        vertexByVid.set(vidHex, { vertex: v, payload });
        return;
      }
    }
  };

  const docRefs: Ref[] = [];
  for (const doc of docs) {
    addExistingVertex(doc.vidHex);
    if (vertexByVid.has(doc.vidHex)) {
      docRefs.push(refFromHex(doc.vidHex, doc.rank));
    }
  }
  if (docRefs.length === 0) return createEmptyMemoryDah(digest);

  const edges: Edge[] = [];
  const docMaxRank = Math.max(...docRefs.map((r) => r.rank));

  for (const draft of drafts) {
    const identity = memoryClaimIdentity(draft.memory);
    if (seen.has(identity)) continue;
    seen.add(identity);

    const resolveList = (ids?: string[]): Ref[] => {
      const refs: Ref[] = [];
      for (const id of ids ?? []) {
        const ref = resolveMemoryRef(id, byVid);
        if (!ref) continue;
        const vidHex = Buffer.from(ref.vid).toString('hex');
        addExistingVertex(vidHex);
        if (vertexByVid.has(vidHex)) refs.push(ref);
      }
      return refs;
    };

    const updateRefs = resolveList(draft.updates);
    const extendRefs = resolveList(draft.extends);
    const deriveRefs = resolveList(draft.derives);

    const linkedMaxRank = Math.max(
      docMaxRank,
      ...updateRefs.map((r) => r.rank),
      ...extendRefs.map((r) => r.rank),
      ...deriveRefs.map((r) => r.rank),
    );
    const rank = linkedMaxRank + 1;

    const normalizedBuckets = [
      ...new Set((draft.buckets ?? []).map((b) => b.trim().toLowerCase()).filter(Boolean)),
    ].sort();
    const payload: MemoryPayload = {
      kind: 'memory',
      namespace: ns,
      memory: draft.memory.trim(),
      memoryKind: draft.memoryKind,
      isStatic: draft.isStatic,
      isInference: Boolean(draft.isInference || deriveRefs.length >= 2),
      buckets: normalizedBuckets,
      forgetAfter: draft.forgetAfter ?? null,
      createdAt: nowIso,
    };

    const mem = makeMemoryVertex(payload, rank, digest);
    vertexByVid.set(mem.vidHex, { vertex: mem.vertex, payload });
    const memRef: Ref = { vid: mem.vidBytes, rank };

    edges.push(makeHyperedge('source', docRefs, [memRef], `source:${ns}:${nowIso}`, digest).edge);
    if (updateRefs.length > 0) {
      edges.push(makeHyperedge('updates', updateRefs, [memRef], `updates:${ns}:${nowIso}`, digest).edge);
    }
    if (extendRefs.length > 0) {
      edges.push(makeHyperedge('extends', extendRefs, [memRef], `extends:${ns}:${nowIso}`, digest).edge);
    }
    if (deriveRefs.length > 0) {
      edges.push(makeHyperedge('derives', deriveRefs, [memRef], `derives:${ns}:${nowIso}`, digest).edge);
    }
  }

  return buildMemoryDah([...vertexByVid.values()], edges, digest);
}

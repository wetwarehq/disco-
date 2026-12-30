import { hasseReduction, type HasseReductionResult, type LatticeValue } from '../lattice/core.js';
import { defineBoundedLattice, type BridgedBoundedLattice } from '../lattice/algebra.js';
import { blake3 } from '../ledger/blake3.js';
import {
  emptyGraph,
  eid,
  joinValidated,
  Refusal,
  root,
  step,
  validate,
  vid,
  type Digest,
  type Edge,
  type Graph,
  type Ref,
  type Vertex,
} from '../ledger/git1.js';
import {
  NAMESPACE_RE,
  type DocumentPayload,
  type MemoryDahState,
  type MemoryEdgeLabel,
  type MemoryPayload,
  type MemoryProfile,
  type MemoryRelationLink,
  type MemoryVertexPayload,
  type MemoryView,
  type TombstonePayload,
} from './types.js';

export interface MemoryClaim {
  subject: string;
  key: string;
  value: string;
}

export type ClaimLatticeState =
  | { kind: 'bot' }
  | { kind: 'value'; claims: ReadonlyMap<string, string> }
  | { kind: 'top' };

export function canonicalizeMemoryText(content: string): string {
  return content.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.!?]+$/, '').trimEnd();
}

export function extractMemoryClaim(content: string): MemoryClaim | null {
  if (/[\r\n]/.test(content.trim())) return null;
  const text = canonicalizeMemoryText(content);
  const slot = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,79}$/u;
  const colon = /^([^:]+):\s*(.+)$/.exec(text);
  if (colon) {
    const path = colon[1]!.trim();
    const dot = path.lastIndexOf('.');
    const subject = dot < 0 ? '' : path.slice(0, dot).trim();
    const key = path.slice(dot + 1).trim();
    const value = colon[2]!;
    if (slot.test(key) && (dot < 0 || slot.test(subject)) && !value.startsWith('//')) {
      return { subject, key, value };
    }
  }
  const assertion = /^(.+?) (is|uses) (.+)$/.exec(text);
  if (!assertion || !slot.test(assertion[1]!)) return null;
  return { subject: assertion[1]!, key: assertion[2]!, value: assertion[3]! };
}

export function memoryClaimSlot(claim: MemoryClaim): string {
  return JSON.stringify([claim.subject, claim.key]);
}

export function memoryClaimIdentity(content: string): string {
  const claim = extractMemoryClaim(content);
  return claim ? JSON.stringify([claim.subject, claim.key, claim.value]) : `text:${canonicalizeMemoryText(content)}`;
}

function claimState(claims: Map<string, string>): ClaimLatticeState {
  return claims.size === 0 ? { kind: 'bot' } : { kind: 'value', claims };
}

export const memoryClaimLattice: BridgedBoundedLattice<ClaimLatticeState> = defineBoundedLattice<ClaimLatticeState>({
  bot: () => ({ kind: 'bot' }),
  top: () => ({ kind: 'top' }),
  leq: (a, b) => b.kind === 'top' || a.kind === 'bot' ||
    (a.kind === 'value' && b.kind === 'value' && [...a.claims].every(([key, value]) => b.claims.get(key) === value)),
  join: (a, b) => {
    if (a.kind === 'top' || b.kind === 'top') return { kind: 'top' };
    if (a.kind === 'bot') return b;
    if (b.kind === 'bot') return a;
    const claims = new Map(a.claims);
    for (const [key, value] of b.claims) {
      if (claims.has(key) && claims.get(key) !== value) return { kind: 'top' };
      claims.set(key, value);
    }
    return claimState(claims);
  },
  meet: (a, b) => meetMemoryClaims(a, b),
});

export function meetMemoryClaims(a: ClaimLatticeState, b: ClaimLatticeState): ClaimLatticeState {
  if (a.kind === 'top') return b;
  if (b.kind === 'top') return a;
  if (a.kind === 'bot' || b.kind === 'bot') return { kind: 'bot' };
  return claimState(new Map([...a.claims].filter(([key, value]) => b.claims.get(key) === value)));
}

export function joinMemoryClaims(memories: readonly MemoryView[]) {
  const superseded = new Set<string>();
  for (const memory of memories) {
    for (const rel of memory.relations) {
      if (rel.label === 'updates') superseded.add(rel.direction === 'out' ? memory.vid : rel.peerVid);
    }
  }
  const groups = new Map<string, MemoryView[]>();
  const slots = new Map<string, { claim: MemoryClaim; values: Set<string>; vids: Set<string> }>();
  let state = memoryClaimLattice.bot();
  for (const memory of memories) {
    if (!memory.isLatest || memory.isForgotten || superseded.has(memory.vid)) continue;
    const identity = memoryClaimIdentity(memory.memory);
    const group = groups.get(identity) ?? [];
    group.push(memory);
    groups.set(identity, group);
    const claim = extractMemoryClaim(memory.memory);
    if (!claim) continue;
    const slot = memoryClaimSlot(claim);
    state = memoryClaimLattice.join(state, claimState(new Map([[slot, claim.value]])));
    const evidence = slots.get(slot) ?? { claim, values: new Set<string>(), vids: new Set<string>() };
    evidence.values.add(claim.value);
    evidence.vids.add(memory.vid);
    slots.set(slot, evidence);
  }
  const entries = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([identity, group]) => {
    group.sort(compareMemoryRecency);
    return { identity, memory: group[0]!, vids: [...new Set(group.map((m) => m.vid))].sort() };
  });
  const conflicts = [...slots].sort(([a], [b]) => a.localeCompare(b))
    .filter(([, evidence]) => evidence.values.size > 1)
    .map(([slot, { claim, values, vids }]) => ({
      slot, key: claim.subject ? `${claim.subject}.${claim.key}` : claim.key,
      values: [...values].sort(), vids: [...vids].sort(),
    }));
  return { state, entries, conflicts };
}

function compareMemoryRecency(a: MemoryView, b: MemoryView): number {
  const timeDiff = (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
  return timeDiff || b.rank - a.rank || a.vid.localeCompare(b.vid);
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

function fromHex(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, 'hex'));
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

export function hashPayload(payload: MemoryVertexPayload, digest: Digest = blake3): Uint8Array {
  return digest(Buffer.from(canonicalJson(payload), 'utf8'));
}

export function normalizeNamespace(namespace: string): string {
  const normalized = namespace.trim().toLowerCase();
  if (!NAMESPACE_RE.test(normalized)) {
    throw new Error(`invalid memory namespace: ${namespace}`);
  }
  return normalized;
}

function safeIdSegment(value: string, maxLen = 48): string {
  const cleaned = value.replace(/[^A-Za-z0-9_.:-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  return (cleaned || 'item').slice(0, maxLen);
}

export function makeVertex(
  id: string,
  rank: number,
  payload: MemoryVertexPayload,
  digest: Digest = blake3,
): { vertex: Vertex; vidBytes: Uint8Array; vidHex: string; payloadHashHex: string } {
  const payloadHash = hashPayload(payload, digest);
  const vertex: Vertex = { id, rank, payload: payloadHash };
  const vidBytes = vid(vertex, digest);
  return {
    vertex,
    vidBytes,
    vidHex: hex(vidBytes),
    payloadHashHex: hex(payloadHash),
  };
}

export function makeDocumentVertex(
  payload: DocumentPayload,
  rank = 0,
  digest: Digest = blake3,
): { vertex: Vertex; vidBytes: Uint8Array; vidHex: string; payloadHashHex: string } {
  const ns = normalizeNamespace(payload.namespace);
  const docSeg = safeIdSegment(payload.docId, 48);
  const id = `doc/${ns}/${docSeg}`.slice(0, 128);
  return makeVertex(id, rank, { ...payload, namespace: ns }, digest);
}

export function makeMemoryVertex(
  payload: MemoryPayload,
  rank: number,
  digest: Digest = blake3,
): { vertex: Vertex; vidBytes: Uint8Array; vidHex: string; payloadHashHex: string } {
  if (!Number.isSafeInteger(rank) || rank < 1) {
    throw new Refusal('rank_violation');
  }
  const ns = normalizeNamespace(payload.namespace);
  const normalized: MemoryPayload = {
    ...payload,
    namespace: ns,
    buckets: [...new Set(payload.buckets.map((b) => b.trim().toLowerCase()).filter(Boolean))].sort(),
  };
  const payloadHash = hashPayload(normalized, digest);
  const id = `mem/${ns}/${hex(payloadHash).slice(0, 16)}`.slice(0, 128);
  const vertex: Vertex = { id, rank, payload: payloadHash };
  const vidBytes = vid(vertex, digest);
  return {
    vertex,
    vidBytes,
    vidHex: hex(vidBytes),
    payloadHashHex: hex(payloadHash),
  };
}

export function makeTombstoneVertex(
  payload: TombstonePayload,
  rank: number,
  digest: Digest = blake3,
): { vertex: Vertex; vidBytes: Uint8Array; vidHex: string; payloadHashHex: string } {
  if (!Number.isSafeInteger(rank) || rank < 1) {
    throw new Refusal('rank_violation');
  }
  const ns = normalizeNamespace(payload.namespace);
  const normalized: TombstonePayload = { ...payload, namespace: ns };
  const payloadHash = hashPayload(normalized, digest);
  const id = `tomb/${ns}/${hex(payloadHash).slice(0, 16)}`.slice(0, 128);
  const vertex: Vertex = { id, rank, payload: payloadHash };
  const vidBytes = vid(vertex, digest);
  return {
    vertex,
    vidBytes,
    vidHex: hex(vidBytes),
    payloadHashHex: hex(payloadHash),
  };
}

function canonicalRefs(refs: Ref[]): Ref[] {
  const byVid = new Map<string, Ref>();
  for (const ref of refs) {
    const key = hex(ref.vid);
    const existing = byVid.get(key);
    if (existing && existing.rank !== ref.rank) {
      throw new Refusal('rank_mismatch');
    }
    byVid.set(key, ref);
  }
  return [...byVid.values()].sort((a, b) => compareBytes(a.vid, b.vid));
}

export function makeHyperedge(
  label: MemoryEdgeLabel,
  src: Ref[],
  tgt: Ref[],
  proofText = '',
  digest: Digest = blake3,
): { edge: Edge; eidBytes: Uint8Array; eidHex: string; proofHex: string } {
  const orderedSrc = canonicalRefs(src);
  const orderedTgt = canonicalRefs(tgt);
  if (orderedSrc.length === 0) throw new Refusal('empty_sources');
  if (orderedTgt.length === 0) throw new Refusal('empty_targets');
  const maxSrcRank = Math.max(...orderedSrc.map((r) => r.rank));
  if (orderedTgt.some((r) => r.rank <= maxSrcRank)) {
    throw new Refusal('rank_violation');
  }
  const proof = digest(Buffer.from(proofText, 'utf8'));
  const edge: Edge = { label, src: orderedSrc, tgt: orderedTgt, proof };
  const eidBytes = eid(edge, digest);
  return { edge, eidBytes, eidHex: hex(eidBytes), proofHex: hex(proof) };
}

export function createEmptyMemoryDah(digest: Digest = blake3): MemoryDahState {
  const graph = emptyGraph();
  return {
    graph,
    payloads: new Map(),
    root: hex(root(graph, digest)),
  };
}

export function buildMemoryDah(
  vertices: { vertex: Vertex; payload: MemoryVertexPayload }[],
  edges: Edge[],
  digest: Digest = blake3,
): MemoryDahState {
  const graph: Graph = {
    vertices: vertices.map((v) => v.vertex),
    edges,
  };
  validate(graph, digest);
  const payloads = new Map<string, MemoryVertexPayload>();
  for (const item of vertices) {
    const key = hex(vid(item.vertex, digest));
    const expectedHash = hex(hashPayload(item.payload, digest));
    if (hex(item.vertex.payload) !== expectedHash) {
      throw new Refusal('collision');
    }
    const existing = payloads.get(key);
    if (existing && canonicalJson(existing) !== canonicalJson(item.payload)) {
      throw new Refusal('collision');
    }
    payloads.set(key, item.payload);
  }
  return {
    graph,
    payloads,
    root: hex(root(graph, digest)),
  };
}

/**
 * Semilattice join (`G₁ ⊔ G₂`): associative, commutative, idempotent union by (vid, eid),
 * preserving strict rank monotonicity (D1–D4) and payload content-address integrity.
 */
export function joinMemoryDah(
  left: MemoryDahState,
  right: MemoryDahState,
  digest: Digest = blake3,
): MemoryDahState {
  const merged = joinValidated(left.graph, right.graph, digest);
  const payloads = new Map<string, MemoryVertexPayload>(left.payloads);
  for (const [key, payload] of right.payloads.entries()) {
    const existing = payloads.get(key);
    if (existing && canonicalJson(existing) !== canonicalJson(payload)) {
      throw new Refusal('collision');
    }
    payloads.set(key, payload);
  }
  return {
    graph: merged,
    payloads,
    root: hex(root(merged, digest)),
  };
}

export interface MemoryDahStepResult {
  state: MemoryDahState;
  previousRoot: string;
  deltaRoot: string;
  nextRoot: string;
  stepHex: string;
}

export function stepMemoryDah(
  previous: MemoryDahState,
  delta: MemoryDahState,
  digest: Digest = blake3,
): MemoryDahStepResult {
  const res = step(previous.graph, delta.graph, digest);
  const payloads = new Map<string, MemoryVertexPayload>(previous.payloads);
  for (const [key, payload] of delta.payloads.entries()) {
    const existing = payloads.get(key);
    if (existing && canonicalJson(existing) !== canonicalJson(payload)) {
      throw new Refusal('collision');
    }
    payloads.set(key, payload);
  }
  const state: MemoryDahState = {
    graph: res.graph,
    payloads,
    root: hex(res.root),
  };
  return {
    state,
    previousRoot: hex(res.previousRoot),
    deltaRoot: hex(res.deltaRoot),
    nextRoot: hex(res.root),
    stepHex: hex(res.step),
  };
}

export function vertexRef(vertex: Vertex, digest: Digest = blake3): Ref {
  return { vid: vid(vertex, digest), rank: vertex.rank };
}

export function refFromHex(vidHex: string, rank: number): Ref {
  return { vid: fromHex(vidHex), rank };
}

export interface ProjectMemoriesOptions {
  now?: number;
  includeForgotten?: boolean;
  includeSuperseded?: boolean;
  namespace?: string;
  digest?: Digest;
}

export function projectMemories(state: MemoryDahState, opts: ProjectMemoriesOptions = {}): MemoryView[] {
  const digest = opts.digest ?? blake3;
  const now = opts.now ?? Date.now();
  const superseded = new Set<string>();
  const forgottenReasons = new Map<string, string>();
  const relationsByVid = new Map<string, MemoryRelationLink[]>();

  const pushRelation = (key: string, link: MemoryRelationLink) => {
    const list = relationsByVid.get(key);
    if (list) list.push(link);
    else relationsByVid.set(key, [link]);
  };

  for (const edge of state.graph.edges) {
    const label = edge.label as MemoryEdgeLabel;
    const srcHexes = edge.src.map((r) => hex(r.vid));
    const tgtHexes = edge.tgt.map((r) => hex(r.vid));
    if (label === 'updates') {
      for (const s of srcHexes) superseded.add(s);
    }
    if (label === 'forgets') {
      const tombPayload = tgtHexes.map((t) => state.payloads.get(t)).find((p) => p?.kind === 'tombstone');
      const reason = tombPayload?.kind === 'tombstone' ? tombPayload.reason : 'forgotten';
      for (const s of srcHexes) {
        if (!forgottenReasons.has(s)) forgottenReasons.set(s, reason);
      }
    }
    for (const s of srcHexes) {
      for (const t of tgtHexes) {
        pushRelation(s, { label, direction: 'out', peerVid: t });
        pushRelation(t, { label, direction: 'in', peerVid: s });
      }
    }
  }

  const views: MemoryView[] = [];
  for (const vertex of state.graph.vertices) {
    const vidHex = hex(vid(vertex, digest));
    const payload = state.payloads.get(vidHex);
    if (!payload || payload.kind !== 'memory') continue;
    if (opts.namespace && payload.namespace !== opts.namespace) continue;

    const isLatest = !superseded.has(vidHex);
    const expired =
      typeof payload.forgetAfter === 'string' && payload.forgetAfter.length > 0
        ? Date.parse(payload.forgetAfter) <= now
        : false;
    const tombReason = forgottenReasons.get(vidHex) ?? null;
    const isForgotten = tombReason !== null || expired;
    const forgetReason = tombReason ?? (expired ? 'expired' : null);

    if (!opts.includeSuperseded && !isLatest) continue;
    if (!opts.includeForgotten && isForgotten) continue;

    views.push({
      vid: vidHex,
      id: vertex.id,
      rank: vertex.rank,
      namespace: payload.namespace,
      memory: payload.memory,
      memoryKind: payload.memoryKind,
      isStatic: payload.isStatic,
      isInference: payload.isInference,
      isLatest,
      isForgotten,
      forgetAfter: payload.forgetAfter ?? null,
      forgetReason,
      buckets: [...payload.buckets],
      ...(payload.metadata ? { metadata: payload.metadata } : {}),
      createdAt: payload.createdAt,
      relations: relationsByVid.get(vidHex) ?? [],
    });
  }

  views.sort((a, b) => {
    const timeDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    if (b.rank !== a.rank) return b.rank - a.rank;
    return a.vid.localeCompare(b.vid);
  });

  return views;
}

export interface ProjectProfileOptions {
  now?: number;
  maxStatic?: number;
  maxDynamic?: number;
  buckets?: string[];
  digest?: Digest;
}

/**
 * Galois projection `α_profile(G)` mapping a memory DAH to always-on static, dynamic,
 * and topic-bucketed facts. Deterministic and cacheable by `state.root`.
 */
export function projectProfile(
  state: MemoryDahState,
  namespace: string,
  opts: ProjectProfileOptions = {},
): MemoryProfile {
  const active = projectMemories(state, {
    now: opts.now,
    includeForgotten: false,
    includeSuperseded: false,
    digest: opts.digest,
  });
  const maxStatic = opts.maxStatic ?? 24;
  const maxDynamic = opts.maxDynamic ?? 16;

  const staticItems = active
    .filter((m) => m.isStatic)
    .sort((a, b) => b.rank - a.rank || Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, maxStatic);

  const dynamicItems = active
    .filter((m) => !m.isStatic)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.rank - a.rank)
    .slice(0, maxDynamic);

  const buckets: Record<string, MemoryView[]> = Object.assign(Object.create(null) as Record<string, MemoryView[]>, {
    preferences: [],
  });
  if (opts.buckets) {
    for (const b of opts.buckets) buckets[b.toLowerCase()] = [];
  }
  for (const m of active) {
    for (const b of m.buckets) {
      if (opts.buckets && !opts.buckets.includes(b)) continue;
      if (!Object.hasOwn(buckets, b)) buckets[b] = [];
      buckets[b]!.push(m);
    }
  }

  return {
    namespace,
    root: state.root,
    static: staticItems,
    dynamic: dynamicItems,
    buckets,
  };
}

/** 1-hop DAH expansion over `extends`, `derives`, and `updates` relations. */
export function relatedMemories(
  state: MemoryDahState,
  seedVids: Iterable<string>,
  opts: { now?: number; includeForgotten?: boolean; digest?: Digest } = {},
): MemoryView[] {
  const seeds = new Set(seedVids);
  const all = projectMemories(state, {
    now: opts.now,
    includeForgotten: opts.includeForgotten ?? false,
    includeSuperseded: true,
    digest: opts.digest,
  });
  const byVid = new Map(all.map((m) => [m.vid, m]));
  const neighborVids = new Set<string>();
  for (const seed of seeds) {
    const view = byVid.get(seed);
    if (!view) continue;
    for (const rel of view.relations) {
      if (rel.label === 'extends' || rel.label === 'derives' || rel.label === 'updates') {
        if (!seeds.has(rel.peerVid) && byVid.has(rel.peerVid)) {
          neighborVids.add(rel.peerVid);
        }
      }
    }
  }
  return [...neighborVids].map((k) => byVid.get(k)!).filter((m) => !m.isForgotten);
}

/**
 * Applies Hasse Reduction (transitive reduction) over directed `extends`/`derives`/`updates`
 * memory relation edges so recall provenance contains only minimal cover edges.
 * Falls back to the unreduced edges if a cycle is present.
 */
export function hasseReduceMemoryRelations(memories: readonly MemoryView[]): HasseReductionResult<string> {
  const nodes = memories.map((m) => m.vid);
  const nodeSet = new Set(nodes);
  const edges: Array<[string, string]> = [];
  for (const m of memories) {
    for (const rel of m.relations) {
      if (
        rel.direction === 'out' &&
        (rel.label === 'extends' || rel.label === 'derives' || rel.label === 'updates') &&
        nodeSet.has(rel.peerVid) &&
        m.vid !== rel.peerVid
      ) {
        edges.push([m.vid, rel.peerVid]);
      }
    }
  }
  try {
    return hasseReduction(nodes, edges);
  } catch {
    return { nodes, edges, removed: 0 };
  }
}

/** Wraps projected memories in a typed `LatticeValue` with support and provenance. */
export function toMemoryLatticeValue(
  memories: MemoryView[],
  dahRootHex: string,
  truncated = false,
): LatticeValue<MemoryView[]> {
  return {
    value: memories,
    support: memories.length,
    completeness: truncated ? 'truncated' : 'complete',
    provenance: [dahRootHex, ...memories.slice(0, 8).map((m) => m.vid)],
  };
}

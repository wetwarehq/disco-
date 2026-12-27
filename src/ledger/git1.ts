import { blake3 } from './blake3.js';
import { mint, verify as verifyStamp, type Stamp } from './bit1.js';

const ID_RE = /^[A-Za-z0-9_.:/-]{1,128}$/;
const HEX32 = /^[0-9a-f]{64}$/;
const GIT1_FORMAT = 'surface1/git-1';
const GIT1_SCOPE = 'surface.git1';
const GIT1_MINIMUM_BITS = 8;
const U64_MAX = 0xffffffffffffffffn;
const ZERO32 = new Uint8Array(32);

export type Digest = (data: Uint8Array) => Uint8Array;

export interface Vertex {
  id: string;
  rank: number;
  payload: Uint8Array;
}

export interface Ref {
  vid: Uint8Array;
  rank: number;
}

export interface Edge {
  label: string;
  src: Ref[];
  tgt: Ref[];
  proof: Uint8Array;
}

export interface Graph {
  vertices: Vertex[];
  edges: Edge[];
}

export interface Git1Step {
  step: Uint8Array;
  previousRoot: Uint8Array;
  deltaRoot: Uint8Array;
  root: Uint8Array;
  graph: Graph;
}

export class Refusal extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = 'Refusal';
  }
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function lp(value: Uint8Array): Uint8Array {
  if (value.length > 0xffffffff) throw new RangeError('length exceeds u32');
  const result = new Uint8Array(4 + value.length);
  new DataView(result.buffer).setUint32(0, value.length, false);
  result.set(value, 4);
  return result;
}

function u64(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0 || BigInt(value) > U64_MAX) {
    throw new RangeError('rank or counter is outside u64');
  }
  const result = new Uint8Array(8);
  new DataView(result.buffer).setBigUint64(0, BigInt(value), false);
  return result;
}

function validBytes(value: Uint8Array, length: number): boolean {
  return value instanceof Uint8Array && value.length === length;
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function hex(value: Uint8Array): string {
  return Buffer.from(value).toString('hex');
}

function fromHex(value: unknown): Uint8Array {
  if (typeof value !== 'string' || !HEX32.test(value)) throw new Error('invalid 32-byte hex');
  return Uint8Array.from(Buffer.from(value, 'hex'));
}

function hash(data: Uint8Array, digest: Digest): Uint8Array {
  const result = digest(data);
  if (!validBytes(result, 32)) throw new Error('hash function must return 32 bytes');
  return result;
}

export function vid(vertex: Vertex, digest: Digest = blake3): Uint8Array {
  if (!ID_RE.test(vertex.id) || !Number.isSafeInteger(vertex.rank) || vertex.rank < 0) {
    throw new Error('invalid vertex');
  }
  if (!validBytes(vertex.payload, 32)) throw new Error('payload must be 32 bytes');
  const id = Buffer.from(vertex.id, 'utf8');
  return hash(concat(Buffer.from('git-v/1\0'), lp(id), u64(vertex.rank), vertex.payload), digest);
}

export function eid(edge: Edge, digest: Digest = blake3): Uint8Array {
  if (typeof edge.label !== 'string' || !validBytes(edge.proof, 32)) throw new Error('invalid edge');
  const refs = (values: Ref[]) => {
    if (values.length > 0xffffffff) throw new RangeError('length exceeds u32');
    const ordered = [...values].sort((left, right) => compareBytes(left.vid, right.vid));
    const count = new Uint8Array(4);
    new DataView(count.buffer).setUint32(0, ordered.length, false);
    return concat(
      count,
      ...ordered.map((ref) => {
        if (!validBytes(ref.vid, 32)) throw new Error('reference vid must be 32 bytes');
        return concat(ref.vid, u64(ref.rank));
      }),
    );
  };
  return hash(
    concat(Buffer.from('git-e/1\0'), lp(Buffer.from(edge.label, 'utf8')), refs(edge.src), refs(edge.tgt), edge.proof),
    digest,
  );
}

function sortedUnique(values: Uint8Array[]): Uint8Array[] {
  const sorted = [...values].sort(compareBytes);
  return sorted.filter((value, index) => index === 0 || compareBytes(value, sorted[index - 1]!) !== 0);
}

function keyBit(key: Uint8Array, depth: number): number {
  return (key[Math.floor(depth / 8)]! >> (7 - (depth % 8))) & 1;
}

function splitDepth(first: Uint8Array, last: Uint8Array, depth: number): number {
  for (let current = depth; current < 256; current += 1) {
    if (keyBit(first, current) !== keyBit(last, current)) return current;
  }
  throw new Error('duplicate trie keys cannot split');
}

export function trie(keys: Iterable<Uint8Array>, digest: Digest = blake3): Uint8Array {
  const values = sortedUnique([...keys]);
  if (values.some((value) => !validBytes(value, 32))) throw new Error('trie keys must be 32 bytes');
  const tree = (start: number, end: number, depth: number): Uint8Array => {
    if (start === end) return ZERO32.slice();
    if (start + 1 === end) return hash(concat(Buffer.from('git-leaf/1\0'), values[start]!), digest);
    const split = splitDepth(values[start]!, values[end - 1]!, depth);
    let low = start + 1;
    let high = end;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (keyBit(values[mid]!, split) === 1) high = mid;
      else low = mid + 1;
    }
    return hash(
      concat(Buffer.from('git-node/1\0'), tree(start, low, split + 1), tree(low, end, split + 1)),
      digest,
    );
  };
  return tree(0, values.length, 0);
}

export function root(graph: Graph, digest: Digest = blake3): Uint8Array {
  return hash(
    concat(
      Buffer.from('git-root/1\0'),
      trie(graph.vertices.map((vertex) => vid(vertex, digest)), digest),
      trie(graph.edges.map((edge) => eid(edge, digest)), digest),
    ),
    digest,
  );
}

function edgeShapes(edges: Edge[]): void {
  for (const edge of edges) {
    if (edge.src.length === 0) throw new Refusal('empty_sources');
    if (edge.tgt.length === 0) throw new Refusal('empty_targets');
    for (const refs of [edge.src, edge.tgt]) {
      const keys = refs.map((ref) => ref.vid);
      if (
        keys.some((key) => !validBytes(key, 32)) ||
        keys.some((key, index) => index > 0 && compareBytes(key, keys[index - 1]!) <= 0)
      ) {
        throw new Refusal('unsorted_or_dup');
      }
    }
  }
}

export function join(left: Graph, right: Graph, digest: Digest = blake3): Graph {
  const vertices = new Map<string, Vertex>();
  for (const vertex of [...left.vertices, ...right.vertices]) {
    const key = hex(vid(vertex, digest));
    const previous = vertices.get(key);
    if (previous && (previous.id !== vertex.id || previous.rank !== vertex.rank || !Buffer.from(previous.payload).equals(Buffer.from(vertex.payload)))) {
      throw new Refusal('collision');
    }
    vertices.set(key, vertex);
  }
  const edges = new Map<string, Edge>();
  for (const edge of [...left.edges, ...right.edges]) {
    const key = hex(eid(edge, digest));
    const previous = edges.get(key);
    if (previous && JSON.stringify(edgeToJSON(previous)) !== JSON.stringify(edgeToJSON(edge))) throw new Refusal('collision');
    edges.set(key, edge);
  }
  return {
    vertices: [...vertices.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value),
    edges: [...edges.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value),
  };
}

export function validate(graph: Graph, digest: Digest = blake3): void {
  const vertices = new Map<string, Vertex>();
  for (const vertex of graph.vertices) {
    const key = hex(vid(vertex, digest));
    const previous = vertices.get(key);
    if (previous && (previous.id !== vertex.id || previous.rank !== vertex.rank || !Buffer.from(previous.payload).equals(Buffer.from(vertex.payload)))) {
      throw new Refusal('collision');
    }
    vertices.set(key, vertex);
  }
  edgeShapes(graph.edges);
  const seenEdges = new Map<string, Edge>();
  for (const edge of graph.edges) {
    const edgeKey = hex(eid(edge, digest));
    const previous = seenEdges.get(edgeKey);
    if (previous && JSON.stringify(edgeToJSON(previous)) !== JSON.stringify(edgeToJSON(edge))) throw new Refusal('collision');
    seenEdges.set(edgeKey, edge);
    const refs = [...edge.src, ...edge.tgt];
    if (refs.some((ref) => !vertices.has(hex(ref.vid)))) throw new Refusal('unknown_vertex');
    if (refs.some((ref) => vertices.get(hex(ref.vid))!.rank !== ref.rank)) throw new Refusal('rank_mismatch');
    const maxSourceRank = Math.max(...edge.src.map((source) => source.rank));
    if (edge.tgt.some((target) => target.rank <= maxSourceRank)) throw new Refusal('rank_violation');
  }
}

export function joinValidated(left: Graph, delta: Graph, digest: Digest = blake3): Graph {
  edgeShapes(left.edges);
  edgeShapes(delta.edges);
  const result = join(left, delta, digest);
  validate(result, digest);
  return result;
}

export function step(previous: Graph, delta: Graph, digest: Digest = blake3): Git1Step {
  validate(previous, digest);
  const graph = joinValidated(previous, delta, digest);
  const previousRoot = root(previous, digest);
  const deltaRoot = root(delta, digest);
  const nextRoot = root(graph, digest);
  const maxRank = Math.max(0, ...graph.vertices.map((vertex) => vertex.rank));
  return {
    step: concat(Buffer.from('git1'), previousRoot, deltaRoot, nextRoot, u64(maxRank)),
    previousRoot,
    deltaRoot,
    root: nextRoot,
    graph,
  };
}

function edgeToJSON(edge: Edge): Record<string, unknown> {
  return {
    eid: hex(eid(edge)),
    label: edge.label,
    proof: hex(edge.proof),
    src: edge.src.map((ref) => ({ rank: ref.rank, vid: hex(ref.vid) })),
    tgt: edge.tgt.map((ref) => ({ rank: ref.rank, vid: hex(ref.vid) })),
  };
}

function graphToJSON(graph: Graph): Record<string, unknown> {
  return {
    edges: [...graph.edges].sort((left, right) => compareBytes(eid(left), eid(right))).map(edgeToJSON),
    vertices: [...graph.vertices]
      .sort((left, right) => compareBytes(vid(left), vid(right)))
      .map((vertex) => ({ id: vertex.id, payload: hex(vertex.payload), rank: vertex.rank, vid: hex(vid(vertex)) })),
  };
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, sortKeys(item)]));
  }
  return value;
}

export interface Git1Record {
  format: typeof GIT1_FORMAT;
  base: Record<string, unknown>;
  delta: Record<string, unknown>;
  delta_root: string;
  previous_root: string;
  root: string;
  stamp: Stamp;
  step: string;
}

export function buildRecord(base: Graph, delta: Graph, stamp: Stamp): string {
  const result = step(base, delta);
  const record: Git1Record = {
    base: graphToJSON(base),
    delta: graphToJSON(delta),
    delta_root: hex(result.deltaRoot),
    format: GIT1_FORMAT,
    previous_root: hex(result.previousRoot),
    root: hex(result.root),
    stamp,
    step: hex(result.step),
  };
  return `${JSON.stringify(sortKeys(record), null, 2)}\n`;
}

function recordGraph(value: unknown): Graph {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Refusal('bad_surface');
  const graph = value as Record<string, unknown>;
  if (Object.keys(graph).sort().join(',') !== 'edges,vertices' || !Array.isArray(graph.vertices) || !Array.isArray(graph.edges)) {
    throw new Refusal('bad_surface');
  }
  try {
    const vertices: Vertex[] = graph.vertices.map((item: unknown) => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new Error('vertex shape');
      const value = item as Record<string, unknown>;
      if (Object.keys(value).sort().join(',') !== 'id,payload,rank,vid') throw new Error('vertex shape');
      if (typeof value.id !== 'string' || typeof value.rank !== 'number') throw new Error('vertex shape');
      const vertex = { id: value.id, rank: value.rank, payload: fromHex(value.payload) };
      if (hex(vid(vertex)) !== value.vid) throw new Error('vertex id mismatch');
      return vertex;
    });
    const edges: Edge[] = graph.edges.map((item: unknown) => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new Error('edge shape');
      const value = item as Record<string, unknown>;
      if (Object.keys(value).sort().join(',') !== 'eid,label,proof,src,tgt') throw new Error('edge shape');
      if (typeof value.label !== 'string' || !Array.isArray(value.src) || !Array.isArray(value.tgt)) throw new Error('edge shape');
      const refs = (items: unknown[]): Ref[] =>
        items.map((ref: unknown) => {
          if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) throw new Error('reference shape');
          const parsed = ref as Record<string, unknown>;
          if (Object.keys(parsed).sort().join(',') !== 'rank,vid' || typeof parsed.rank !== 'number') {
            throw new Error('reference shape');
          }
          return { rank: parsed.rank, vid: fromHex(parsed.vid) };
        });
      const edge = { label: value.label, src: refs(value.src), tgt: refs(value.tgt), proof: fromHex(value.proof) };
      if (hex(eid(edge)) !== value.eid) throw new Error('edge id mismatch');
      return edge;
    });
    const parsed = { vertices, edges };
    if (JSON.stringify(graphToJSON(parsed)) !== JSON.stringify(graph)) throw new Error('graph entries are not canonical');
    return parsed;
  } catch {
    throw new Refusal('bad_surface');
  }
}

export interface ParsedRecord {
  base: Graph;
  delta: Graph;
  stamp: Stamp;
  challenge: Uint8Array;
  data: Record<string, unknown>;
}

export function parseRecord(text: string): ParsedRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Refusal('bad_surface');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Refusal('bad_surface');
  const data = parsed as Record<string, unknown>;
  if (
    Object.keys(data).sort().join(',') !== 'base,delta,delta_root,format,previous_root,root,stamp,step' ||
    data.format !== GIT1_FORMAT ||
    `${JSON.stringify(sortKeys(data), null, 2)}\n` !== text
  ) {
    throw new Refusal('bad_surface');
  }
  const base = recordGraph(data.base);
  const delta = recordGraph(data.delta);
  if (
    typeof data.delta_root !== 'string' ||
    !HEX32.test(data.delta_root) ||
    typeof data.previous_root !== 'string' ||
    !HEX32.test(data.previous_root) ||
    typeof data.root !== 'string' ||
    !HEX32.test(data.root) ||
    typeof data.step !== 'string' ||
    !/^[0-9a-f]{216}$/.test(data.step)
  ) {
    throw new Refusal('bad_surface');
  }
  const stamp = data.stamp;
  if (stamp === null || typeof stamp !== 'object' || Array.isArray(stamp)) throw new Refusal('bad_stamp');
  const challenge = (stamp as Record<string, unknown>).challenge;
  if (typeof challenge !== 'string' || !HEX32.test(challenge)) throw new Refusal('bad_stamp');
  return { base, delta, stamp: stamp as Stamp, challenge: fromHex(challenge), data };
}

export function verifyRecord(text: string): Git1Step {
  const record = parseRecord(text);
  const challengeHex = hex(record.challenge);
  const stampCode = verifyStamp(
    record.stamp,
    GIT1_MINIMUM_BITS,
    new Set([challengeHex]),
    new Set(),
    { scope: GIT1_SCOPE, payload: root(record.delta) },
  );
  if (stampCode) throw new Refusal(stampCode);
  const result = step(record.base, record.delta);
  if (
    record.data.delta_root !== hex(result.deltaRoot) ||
    record.data.previous_root !== hex(result.previousRoot) ||
    record.data.root !== hex(result.root) ||
    record.data.step !== hex(result.step)
  ) {
    throw new Refusal('bad_head');
  }
  return result;
}

export function mintGit1Stamp(delta: Graph, challenge: Uint8Array): Stamp {
  return mint(GIT1_SCOPE, root(delta), challenge, GIT1_MINIMUM_BITS);
}

export function emptyGraph(): Graph {
  return { vertices: [], edges: [] };
}

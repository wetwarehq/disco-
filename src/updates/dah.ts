import { blake3 } from '../ledger/blake3.js';
import { emptyGraph, joinValidated, root, vid, type Edge, type Graph, type Vertex } from '../ledger/git1.js';
import { canonicalJson } from '../memory/dah.js';

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const hash = (value: unknown) => blake3(Buffer.from(canonicalJson(value), 'utf8'));
const segment = (value: string) => value.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 40) || 'feed';

/** Rank-0 source item: identity is the feed and the item's guid, so a re-polled item joins to itself. */
export function itemVertex(feedId: string, guid: string): { vertex: Vertex; vidHex: string } {
  const payload = hash({ kind: 'source_item', feed: feedId, guid });
  const vertex: Vertex = { id: `news/${segment(feedId)}/${hex(payload).slice(0, 16)}`, rank: 0, payload };
  return { vertex, vidHex: hex(vid(vertex)) };
}

/** Rank-1 trigger recording why an item was kept, linked from its item by a `triggers` edge. */
export function triggerDelta(
  item: Vertex,
  trigger: { feedId: string; score: number; shared: string[] },
): Graph {
  const itemVid = vid(item);
  const payload = hash({
    kind: 'trigger',
    item: hex(itemVid),
    feed: trigger.feedId,
    score: Math.round(trigger.score * 1000) / 1000,
    shared: [...trigger.shared].sort(),
  });
  const vertex: Vertex = { id: `trigger/${segment(trigger.feedId)}/${hex(payload).slice(0, 16)}`, rank: 1, payload };
  const edge: Edge = {
    label: 'triggers',
    src: [{ vid: itemVid, rank: 0 }],
    tgt: [{ vid: vid(vertex), rank: 1 }],
    proof: blake3(Buffer.from(trigger.shared.join('\n'), 'utf8')),
  };
  return { vertices: [item, vertex], edges: [edge] };
}

export function joinUpdates(graph: Graph, deltas: Graph[]): Graph {
  if (deltas.length === 0) return graph;
  // One join, so the whole graph is validated once per batch rather than once per item.
  return joinValidated(graph, {
    vertices: deltas.flatMap((delta) => delta.vertices),
    edges: deltas.flatMap((delta) => delta.edges),
  });
}

export function rootHex(graph: Graph): string {
  return hex(root(graph));
}

export function serializeGraph(graph: Graph): string {
  return JSON.stringify({
    vertices: graph.vertices.map((v) => ({ id: v.id, rank: v.rank, payload: hex(v.payload) })),
    edges: graph.edges.map((e) => ({
      label: e.label,
      src: e.src.map((r) => ({ vid: hex(r.vid), rank: r.rank })),
      tgt: e.tgt.map((r) => ({ vid: hex(r.vid), rank: r.rank })),
      proof: hex(e.proof),
    })),
  });
}

export function deserializeGraph(raw: string | null): Graph {
  if (!raw) return emptyGraph();
  const bytes = (value: string) => Uint8Array.from(Buffer.from(value, 'hex'));
  const parsed = JSON.parse(raw) as {
    vertices: { id: string; rank: number; payload: string }[];
    edges: { label: string; src: { vid: string; rank: number }[]; tgt: { vid: string; rank: number }[]; proof: string }[];
  };
  return {
    vertices: parsed.vertices.map((v) => ({ id: v.id, rank: v.rank, payload: bytes(v.payload) })),
    edges: parsed.edges.map((e) => ({
      label: e.label,
      src: e.src.map((r) => ({ vid: bytes(r.vid), rank: r.rank })),
      tgt: e.tgt.map((r) => ({ vid: bytes(r.vid), rank: r.rank })),
      proof: bytes(e.proof),
    })),
  };
}


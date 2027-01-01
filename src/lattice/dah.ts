import { blake3 } from '../ledger/blake3.js';
import { hex, utf8Digest } from '../ledger/codec.js';
import {
  emptyGraph,
  join,
  root,
  vid,
  type Digest,
  type Edge,
  type Graph,
  type Vertex,
} from '../ledger/git1.js';
import { fileOps, type ModuleOp } from './ir.js';
import type { LatticeAnalysis } from './analysis.js';

export interface LatticeDahProjection {
  graph: Graph;
  rootBytes: Uint8Array;
  rootHex: string;
}

function shortId(prefix: string, key: string, digest: Digest): string {
  const hash = hex(digest(Buffer.from(key, 'utf8'))).slice(0, 16);
  return `${prefix}/${hash}`;
}

/**
 * Projects an MLIR ModuleOp + LatticeAnalysis into a validated `git/1` join-semilattice DAH.
 * Rank 0: source files (`file/<hash16>`)
 * Rank 1: symbols (`sym/<hash16>`) with `contains` edges from their file
 * Rank 2: module analysis state (`analysis/<hash16>`) with `analyzes` edges from files
 */
export function projectLatticeToDah(
  module: ModuleOp,
  analysis: LatticeAnalysis,
  digest: Digest = blake3,
  abstraction?: { generation: number; loss: number; refinedFiles: string[] },
): LatticeDahProjection {
  const vertices: Vertex[] = [];
  const edges: Edge[] = [];
  const fileVertexByPath = new Map<string, Vertex>();

  for (const fOp of [...fileOps(module)].sort((a, b) => a.loc.file.localeCompare(b.loc.file))) {
    const filePath = fOp.loc.file;
    const sha = String(fOp.attrs.sha256 ?? '');
    const effectTags = (analysis.propagatedEffects[filePath]?.tags ?? []).join(',');
    const vertex: Vertex = {
      id: shortId('file', filePath, digest),
      rank: 0,
      payload: utf8Digest(
        JSON.stringify({
          path: filePath,
          dialect: fOp.dialect,
          sha256: sha,
          lines: fOp.attrs.lines ?? 0,
          effects: effectTags,
        }),
        digest,
      ),
    };
    vertices.push(vertex);
    fileVertexByPath.set(filePath, vertex);
  }

  for (const sym of Object.values(module.symbols).sort((a, b) => a.qname.localeCompare(b.qname))) {
    const fileVertex = fileVertexByPath.get(sym.file);
    if (!fileVertex) continue;
    const symVertex: Vertex = {
      id: shortId('sym', sym.qname, digest),
      rank: 1,
      payload: utf8Digest(
        JSON.stringify({
          qname: sym.qname,
          kind: sym.kind,
          exported: sym.exported,
          line: sym.line,
          lines: sym.lines,
        }),
        digest,
      ),
    };
    vertices.push(symVertex);
    edges.push({
      label: 'contains',
      src: [{ vid: vid(fileVertex, digest), rank: fileVertex.rank }],
      tgt: [{ vid: vid(symVertex, digest), rank: symVertex.rank }],
      proof: utf8Digest(`contains:${sym.file}->${sym.qname}`, digest),
    });
  }

  const analysisVertex: Vertex = {
    id: shortId('analysis', module.name, digest),
    rank: 2,
    payload: utf8Digest(
      JSON.stringify({
        name: module.name,
        files: module.stats.files,
        ops: module.stats.ops,
        cycles: analysis.cycles,
        taintFindings: analysis.taintFindings.map((f) => `${f.file}:${f.rule}`).sort(),
        ...(abstraction ? { abstraction } : {}),
      }),
      digest,
    ),
  };
  vertices.push(analysisVertex);

  const fileRefs = [...fileVertexByPath.values()].map((vertex) => ({
    vid: vid(vertex, digest),
    rank: vertex.rank,
  }));
  if (fileRefs.length > 0) {
    edges.push({
      label: 'analyzes',
      src: fileRefs,
      tgt: [{ vid: vid(analysisVertex, digest), rank: analysisVertex.rank }],
      proof: utf8Digest(`analyzes:${module.name}:${fileRefs.length}`, digest),
    });
  }

  const graph = join(emptyGraph(), { vertices, edges }, digest);
  const rootBytes = root(graph, digest);
  return {
    graph,
    rootBytes,
    rootHex: hex(rootBytes),
  };
}

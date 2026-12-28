import { blake3 } from '../ledger/blake3.js';
import { emptyGraph, join, root, vid, type Graph, type Vertex } from '../ledger/git1.js';
import { candidateKey, leq, type Candidate } from './lattice.js';

export interface ScoreVector {
  passedChecks: ReadonlySet<string>;
  criticUtility: number;
  killedMutants: ReadonlySet<string>;
}

export function containsAll(actual: ReadonlySet<string>, required: ReadonlySet<string>): boolean {
  for (const value of required) if (!actual.has(value)) return false;
  return true;
}

export function scoreLeq(before: ScoreVector, after: ScoreVector): boolean {
  return Number.isFinite(before.criticUtility) && Number.isFinite(after.criticUtility)
    && before.criticUtility <= after.criticUtility
    && containsAll(after.passedChecks, before.passedChecks)
    && containsAll(after.killedMutants, before.killedMutants);
}

export function admitCandidate(base: Candidate, baseScore: ScoreVector, next: Candidate, nextScore: ScoreVector): boolean {
  return !next.conflict && leq(base, next) && scoreLeq(baseScore, nextScore);
}

export interface JoinTrace {
  graph: Graph;
  root: string;
}

function hashText(text: string): Uint8Array {
  return blake3(Buffer.from(text));
}

export function recordJoinTrace(previous: Graph | undefined, base: Candidate, joined: Candidate, score: ScoreVector): JoinTrace {
  if (!admitCandidate(base, score, joined, score)) throw new Error('cannot trace an invalid join');
  const graph = previous ?? emptyGraph();
  const latest = graph.vertices.reduce<Vertex | undefined>(
    (tip, vertex) => !tip || vertex.rank > tip.rank ? vertex : tip, undefined,
  );
  const basePayload = hashText(candidateKey(base));
  const source = latest ?? { id: 'rsi:base', rank: 0, payload: basePayload };
  if (!Buffer.from(source.payload).equals(basePayload)) throw new Error('join does not extend trace tip');
  const target: Vertex = { id: 'rsi:join', rank: source.rank + 1, payload: hashText(candidateKey(joined)) };
  const proof = hashText(JSON.stringify([
    [...score.passedChecks].sort(),
    score.criticUtility,
    [...score.killedMutants].sort(),
  ]));
  const extended = join(graph, {
    vertices: [source, target],
    edges: [{
      label: 'join',
      src: [{ vid: vid(source), rank: source.rank }],
      tgt: [{ vid: vid(target), rank: target.rank }],
      proof,
    }],
  });
  return { graph: extended, root: Buffer.from(root(extended)).toString('hex') };
}

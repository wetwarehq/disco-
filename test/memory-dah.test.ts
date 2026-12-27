import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Refusal, root, type Digest } from '../src/ledger/git1.js';
import {
  buildMemoryDah,
  createEmptyMemoryDah,
  joinMemoryDah,
  makeDocumentVertex,
  makeHyperedge,
  makeMemoryVertex,
  makeTombstoneVertex,
  normalizeNamespace,
  projectMemories,
  projectProfile,
  relatedMemories,
  stepMemoryDah,
  vertexRef,
} from '../src/memory/dah.js';
import type { DocumentPayload, MemoryPayload, TombstonePayload } from '../src/memory/types.js';

const sha256Digest: Digest = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest());

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

function docEntry(payload: DocumentPayload, rank = 0, digest?: Digest) {
  const built = makeDocumentVertex(payload, rank, digest);
  return { ...built, payload };
}

function memEntry(payload: MemoryPayload, rank: number, digest?: Digest) {
  const built = makeMemoryVertex(payload, rank, digest);
  return { ...built, payload };
}

function tombEntry(payload: TombstonePayload, rank: number, digest?: Digest) {
  const built = makeTombstoneVertex(payload, rank, digest);
  return { ...built, payload };
}

describe('memory join-semilattice::DAH', () => {
  it('satisfies join-semilattice laws (associativity, commutativity, idempotence)', () => {
    const docA = docEntry({
      kind: 'document',
      namespace: 'user:1',
      docId: 'd1',
      content: 'User prefers TypeScript over JavaScript',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const memA = memEntry(
      {
        kind: 'memory',
        namespace: 'user:1',
        memory: 'User prefers TypeScript over JavaScript',
        memoryKind: 'preference',
        isStatic: true,
        isInference: false,
        buckets: ['preferences'],
        createdAt: '2026-01-01T00:01:00.000Z',
      },
      1,
    );
    const edgeA = makeHyperedge('source', [vertexRef(docA.vertex)], [vertexRef(memA.vertex)]).edge;
    const A = buildMemoryDah([docA, memA], [edgeA]);

    const docB = docEntry({
      kind: 'document',
      namespace: 'user:1',
      docId: 'd2',
      content: 'User works on wetwarehq/disco- in Sydney',
      createdAt: '2026-01-02T00:00:00.000Z',
    });
    const memB = memEntry(
      {
        kind: 'memory',
        namespace: 'user:1',
        memory: 'User works on wetwarehq/disco- in Sydney',
        memoryKind: 'fact',
        isStatic: true,
        isInference: false,
        buckets: ['facts'],
        createdAt: '2026-01-02T00:01:00.000Z',
      },
      1,
    );
    const edgeB = makeHyperedge('source', [vertexRef(docB.vertex)], [vertexRef(memB.vertex)]).edge;
    const B = buildMemoryDah([docB, memB], [edgeB]);

    const memC = memEntry(
      {
        kind: 'memory',
        namespace: 'user:1',
        memory: 'User is building a TypeScript Discord fleet in Sydney',
        memoryKind: 'fact',
        isStatic: false,
        isInference: true,
        buckets: ['facts'],
        createdAt: '2026-01-03T00:00:00.000Z',
      },
      2,
    );
    const edgeC = makeHyperedge('derives', [vertexRef(memA.vertex), vertexRef(memB.vertex)], [vertexRef(memC.vertex)]).edge;
    const C = buildMemoryDah([docA, memA, docB, memB, memC], [edgeA, edgeB, edgeC]);

    // Idempotence: A ⊔ A = A
    expect(toHex(root(joinMemoryDah(A, A).graph))).toBe(toHex(root(A.graph)));

    // Commutativity: A ⊔ B = B ⊔ A
    const ab = joinMemoryDah(A, B);
    const ba = joinMemoryDah(B, A);
    expect(toHex(root(ab.graph))).toBe(toHex(root(ba.graph)));

    // Associativity: (A ⊔ B) ⊔ C = A ⊔ (B ⊔ C)
    const ab_c = joinMemoryDah(ab, C);
    const a_bc = joinMemoryDah(A, joinMemoryDah(B, C));
    expect(toHex(root(ab_c.graph))).toBe(toHex(root(a_bc.graph)));
  });

  it('enforces D1-D4 invariants and refuses rank inversion or payload collisions', () => {
    const doc = docEntry({
      kind: 'document',
      namespace: 'user:1',
      docId: 'd1',
      content: 'Fact',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const memRank1 = memEntry(
      {
        kind: 'memory',
        namespace: 'user:1',
        memory: 'Fact at rank 1',
        memoryKind: 'fact',
        isStatic: true,
        isInference: false,
        buckets: ['facts'],
        createdAt: '2026-01-01T00:01:00.000Z',
      },
      1,
    );

    // D1 rank monotonicity refusal: target rank must be strictly > max source rank
    expect(() => makeHyperedge('updates', [vertexRef(memRank1.vertex)], [vertexRef(doc.vertex)])).toThrow(Refusal);
    expect(() => makeHyperedge('updates', [vertexRef(memRank1.vertex)], [vertexRef(memRank1.vertex)])).toThrow(Refusal);

    // Empty source/target refusal
    expect(() => makeHyperedge('source', [], [vertexRef(memRank1.vertex)])).toThrow(Refusal);
    expect(() => makeHyperedge('source', [vertexRef(doc.vertex)], [])).toThrow(Refusal);

    // Dangling vertex reference refusal
    const orphanEdge = makeHyperedge('source', [vertexRef(doc.vertex)], [vertexRef(memRank1.vertex)]).edge;
    expect(() => buildMemoryDah([memRank1], [orphanEdge])).toThrow(Refusal);
  });

  it('encodes updates, extends, derives, and monotone tombstones cleanly in projections', () => {
    const doc = docEntry({
      kind: 'document',
      namespace: 'user:1',
      docId: 'd1',
      content: 'User lives in Melbourne. Actually moved to Sydney and works on disco-.',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const mOld = memEntry(
      {
        kind: 'memory',
        namespace: 'user:1',
        memory: 'User lives in Melbourne',
        memoryKind: 'fact',
        isStatic: true,
        isInference: false,
        buckets: ['facts'],
        createdAt: '2026-01-01T00:01:00.000Z',
      },
      1,
    );
    const mNew = memEntry(
      {
        kind: 'memory',
        namespace: 'user:1',
        memory: 'User lives in Sydney',
        memoryKind: 'fact',
        isStatic: true,
        isInference: false,
        buckets: ['facts'],
        createdAt: '2026-01-02T00:01:00.000Z',
      },
      2,
    );
    const mDetail = memEntry(
      {
        kind: 'memory',
        namespace: 'user:1',
        memory: 'User works on disco- from Sydney',
        memoryKind: 'episode',
        isStatic: false,
        isInference: false,
        buckets: ['work'],
        createdAt: '2026-01-02T00:02:00.000Z',
      },
      3,
    );
    const mTemp = memEntry(
      {
        kind: 'memory',
        namespace: 'user:1',
        memory: 'Temporary lunch note',
        memoryKind: 'episode',
        isStatic: false,
        isInference: false,
        buckets: [],
        createdAt: '2026-01-02T00:03:00.000Z',
      },
      1,
    );
    const tomb = tombEntry(
      {
        kind: 'tombstone',
        namespace: 'user:1',
        reason: 'user_forget',
        createdAt: '2026-01-03T00:00:00.000Z',
      },
      2,
    );

    const state = buildMemoryDah(
      [doc, mOld, mNew, mDetail, mTemp, tomb],
      [
        makeHyperedge('source', [vertexRef(doc.vertex)], [vertexRef(mOld.vertex)]).edge,
        makeHyperedge('updates', [vertexRef(mOld.vertex)], [vertexRef(mNew.vertex)]).edge,
        makeHyperedge('extends', [vertexRef(mNew.vertex)], [vertexRef(mDetail.vertex)]).edge,
        makeHyperedge('forgets', [vertexRef(mTemp.vertex)], [vertexRef(tomb.vertex)]).edge,
      ],
    );

    const views = projectMemories(state, { includeSuperseded: true, includeForgotten: true });
    const byVid = new Map(views.map((v) => [v.vid, v]));

    expect(byVid.get(mOld.vidHex)?.isLatest).toBe(false);
    expect(byVid.get(mNew.vidHex)?.isLatest).toBe(true);
    expect(byVid.get(mDetail.vidHex)?.isLatest).toBe(true);
    expect(byVid.get(mTemp.vidHex)?.isForgotten).toBe(true);

    // Default projection returns only active, latest memories
    const active = projectMemories(state);
    expect(active.map((v) => v.vid)).not.toContain(mOld.vidHex);
    expect(active.map((v) => v.vid)).not.toContain(mTemp.vidHex);
    expect(active.map((v) => v.vid)).toContain(mNew.vidHex);
    expect(active.map((v) => v.vid)).toContain(mDetail.vidHex);

    const profile = projectProfile(state, 'user:1');
    expect(profile.static.map((m) => m.memory)).toEqual(['User lives in Sydney']);
    expect(profile.dynamic.map((m) => m.memory)).toEqual(['User works on disco- from Sydney']);

    const related = relatedMemories(state, [mNew.vidHex]);
    expect(related.map((m) => m.vid)).toContain(mDetail.vidHex);
    expect(related.map((m) => m.vid)).not.toContain(mTemp.vidHex);
  });

  it('supports injectable SHA-256 digest for %og-dah/1 compatibility and git/1 step chaining', () => {
    const doc = docEntry(
      {
        kind: 'document',
        namespace: 'user:42',
        docId: 'doc-1',
        content: 'SHA-256 DAH check',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      0,
      sha256Digest,
    );
    const delta = buildMemoryDah([doc], [], sha256Digest);
    const empty = createEmptyMemoryDah(sha256Digest);
    const res = stepMemoryDah(empty, delta, sha256Digest);
    expect(res.previousRoot).toHaveLength(64);
    expect(res.nextRoot).toHaveLength(64);
    expect(res.nextRoot).not.toBe(res.previousRoot);
    expect(res.stepHex.length).toBeGreaterThan(0);
  });

  it('normalizes and validates namespaces', () => {
    expect(normalizeNamespace(' User:123 ')).toBe('user:123');
    expect(() => normalizeNamespace('invalid namespace with spaces!')).toThrow();
  });
});

import { describe, expect, it } from 'vitest';
import {
  buildThreadGraph,
  computeCoboundaryTensions,
  evaluateLatticeKernel,
  joinThreadGraphs,
  makeAtom,
  restrictNeighborStalk,
} from '../src/sheaf/kernel.js';
import { normalizeVector } from '../src/tools/openrouter-embeddings.js';
import type { ThreadStalk } from '../src/sheaf/types.js';

function makeStalk(
  threadId: string,
  texts: { kind: 'fact' | 'decision' | 'summary'; topic: string; text: string }[],
  embedding: number[] | null = null,
): ThreadStalk {
  const atoms = texts.map((item, idx) =>
    makeAtom({
      threadId,
      kind: item.kind,
      topic: item.topic,
      text: item.text,
      rank: idx + 1,
      createdAt: 1_700_000_000_000 + idx * 1000,
    }),
  );
  const { graph, rootHex, activeAtoms } = buildThreadGraph(threadId, 'g1', 'c1', atoms);
  return {
    threadId,
    guildId: 'g1',
    parentChannelId: 'c1',
    discordThreadId: threadId.split(':').at(-1) ?? null,
    label: threadId,
    graph,
    rootHex,
    atoms: activeAtoms,
    nomenclature: [...new Set(activeAtoms.flatMap((a) => a.nomenclature))].sort(),
    prose: activeAtoms.map((a) => a.prose).join(' '),
    proseHash: 'hash-' + threadId,
    embedding: embedding ? normalizeVector(embedding) : null,
    updatedAt: 1_700_000_010_000,
  };
}

describe('cellular sheaf kernel over git/1 join-semilattice', () => {
  it('satisfies join-semilattice associativity, commutativity, and idempotence', () => {
    const s1 = makeStalk('thread:g1:t1', [{ kind: 'decision', topic: 'storage', text: 'Use SQLite WAL for WET-198.' }]);
    const s2 = makeStalk('thread:g1:t2', [{ kind: 'fact', topic: 'crypto', text: 'OpenBao seals secrets with X25519MLKEM1024.' }]);
    const s3 = makeStalk('thread:g1:t3', [{ kind: 'summary', topic: 'routing', text: 'Keep Prompt.system frozen for caching.' }]);

    // Commutativity: G1 ⊔ G2 == G2 ⊔ G1
    const j12 = joinThreadGraphs([s1.graph, s2.graph]);
    const j21 = joinThreadGraphs([s2.graph, s1.graph]);
    expect(j12.rootHex).toBe(j21.rootHex);

    // Associativity: (G1 ⊔ G2) ⊔ G3 == G1 ⊔ (G2 ⊔ G3)
    const leftAssoc = joinThreadGraphs([j12.graph, s3.graph]);
    const j23 = joinThreadGraphs([s2.graph, s3.graph]);
    const rightAssoc = joinThreadGraphs([s1.graph, j23.graph]);
    expect(leftAssoc.rootHex).toBe(rightAssoc.rootHex);

    // Idempotence: G1 ⊔ G1 == G1
    const idem = joinThreadGraphs([s1.graph, s1.graph]);
    expect(idem.rootHex).toBe(s1.rootHex);
  });

  it('filters superseded and tombstoned atoms monotonically', () => {
    const a1 = makeAtom({
      threadId: 'thread:g1:t1',
      kind: 'decision',
      topic: 'cache',
      text: 'Use in-memory cache for WET-198.',
      rank: 1,
    });
    const a2 = makeAtom({
      threadId: 'thread:g1:t1',
      kind: 'decision',
      topic: 'cache',
      text: 'Switch WET-198 cache to SQLite WAL.',
      rank: 2,
      supersedes: [a1.vidHex],
    });
    const tomb = makeAtom({
      threadId: 'thread:g1:t1',
      kind: 'tombstone',
      topic: 'cache',
      text: 'Forget obsolete WET-198 cache note.',
      rank: 3,
      supersedes: [a2.vidHex],
    });

    const step1 = buildThreadGraph('thread:g1:t1', 'g1', 'c1', [a1, a2]);
    expect(step1.activeAtoms.map((a) => a.vidHex)).toEqual([a2.vidHex]);

    const step2 = buildThreadGraph('thread:g1:t1', 'g1', 'c1', [a1, a2, tomb]);
    expect(step2.activeAtoms).toEqual([]);
  });

  it('couples threads via lattice nomenclature + prose embeddings and detects coboundary tensions', () => {
    const left = makeStalk(
      'thread:g1:t1',
      [{ kind: 'decision', topic: 'storage', text: 'We will enable guild scope for WET-198 thread linking.' }],
      [1, 0, 0],
    );
    const right = makeStalk(
      'thread:g1:t2',
      [
        { kind: 'decision', topic: 'storage', text: 'We should not enable guild scope for WET-198 thread linking.' },
        { kind: 'fact', topic: 'unrelated', text: 'Lunch is at noon in the kitchen.' },
      ],
      [0.95, 0.31, 0],
    );

    const edge = evaluateLatticeKernel(left, right);
    expect(edge.sharedNomenclature).toContain('issue:WET-198');
    expect(edge.latticeScore).toBeGreaterThan(0.5);
    expect(edge.embeddingScore).toBeGreaterThan(0.9);
    expect(edge.kernelScore).toBeGreaterThan(0.6);

    const tensions = computeCoboundaryTensions(left, right);
    expect(tensions.length).toBe(1);
    expect(tensions[0]!.topic).toBe('storage');

    // Restriction map excludes unrelated neighbor facts even when maxAtoms > 1.
    const restricted = restrictNeighborStalk(left.nomenclature, left.prose, right, edge, 4);
    expect(restricted.atoms).toHaveLength(1);
    expect(restricted.atoms[0]!.text).toContain('WET-198');
  });

  it('does not flag paraphrased agreeing decisions as a cross-thread conflict', () => {
    const left = makeStalk('g:t-a', [
      { kind: 'decision', topic: 'storage', text: 'For WET-198 we decided to use SQLite WAL for stalks.' },
    ]);
    const right = makeStalk('g:t-b', [
      { kind: 'decision', topic: 'storage', text: 'Confirmed: WET-198 will go with SQLite WAL for persistence.' },
    ]);
    expect(computeCoboundaryTensions(left, right)).toEqual([]);
  });

  it('flags affirmative conflicting prose decisions such as SQLite vs Postgres on the same issue', () => {
    const left = makeStalk('g:t-a', [
      { kind: 'decision', topic: 'wet-198', text: 'For WET-198 we decided to use SQLite for stalks.' },
    ]);
    const right = makeStalk('g:t-b', [
      { kind: 'decision', topic: 'wet-198', text: 'For WET-198 we decided to use Postgres for stalks.' },
    ]);
    const tensions = computeCoboundaryTensions(left, right);
    expect(tensions).toHaveLength(1);
    expect(tensions[0]!.topic).toBe('wet-198');
  });

  it('does not flag compatible tool decisions for different jobs or same repo via slug vs URL', () => {
    const differentJobsLeft = makeStalk('g:t-a', [
      { kind: 'decision', topic: 'wet-198', text: 'For WET-198 we decided to use SQLite for stalks.' },
    ]);
    const differentJobsRight = makeStalk('g:t-b', [
      { kind: 'decision', topic: 'wet-198', text: 'For WET-198 we decided to use Vitest for testing.' },
    ]);
    expect(computeCoboundaryTensions(differentJobsLeft, differentJobsRight)).toEqual([]);

    const slugLeft = makeStalk('g:t-c', [
      { kind: 'decision', topic: 'wet-198', text: 'For WET-198 we decided to use wetwarehq/disco- for stalks.' },
    ]);
    const urlRight = makeStalk('g:t-d', [
      {
        kind: 'decision',
        topic: 'wet-198',
        text: 'For WET-198 we decided to use https://github.com/wetwarehq/disco- for stalks.',
      },
    ]);
    expect(computeCoboundaryTensions(slugLeft, urlRight)).toEqual([]);

    const imgLeft = makeStalk('g:t-e', [
      { kind: 'decision', topic: 'wet-198', text: 'For WET-198 we decided to use postgres:16 for stalks.' },
    ]);
    const imgRight = makeStalk('g:t-f', [
      { kind: 'decision', topic: 'wet-198', text: 'For WET-198 we decided to use postgres:17 for stalks.' },
    ]);
    expect(computeCoboundaryTensions(imgLeft, imgRight)).toHaveLength(1);

    const regLeft = makeStalk('g:t-g', [
      {
        kind: 'decision',
        topic: 'wet-198',
        text: 'For WET-198 we decided to use https://registry.example.com/v2 for containers.',
      },
    ]);
    const regRight = makeStalk('g:t-h', [
      { kind: 'decision', topic: 'wet-198', text: 'For WET-198 we decided to use ghcr for containers.' },
    ]);
    expect(computeCoboundaryTensions(regLeft, regRight)).toHaveLength(1);
  });
});

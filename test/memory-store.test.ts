import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildMemoryDah,
  makeDocumentVertex,
  makeHyperedge,
  makeMemoryVertex,
  vertexRef,
} from '../src/memory/dah.js';
import { buildFtsQuery, MemoryStore } from '../src/memory/store.js';
import type { DocumentPayload, MemoryPayload } from '../src/memory/types.js';

const dirs: string[] = [];
function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'disco-mem-store-'));
  dirs.push(dir);
  return join(dir, 'memory.db');
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('MemoryStore (SQLite WAL + FTS5)', () => {
  it('persists DAH state, step roots, and FTS5 indexes across restarts', () => {
    const dbPath = tempDbPath();
    const store1 = new MemoryStore(dbPath);

    const docPayload: DocumentPayload = {
      kind: 'document',
      namespace: 'user:1',
      docId: 'doc-1',
      title: 'Preferences',
      content: 'User prefers dark mode and compact Markdown tables.',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const doc = makeDocumentVertex(docPayload);
    const memPayload: MemoryPayload = {
      kind: 'memory',
      namespace: 'user:1',
      memory: 'User prefers compact Markdown tables',
      memoryKind: 'preference',
      isStatic: true,
      isInference: false,
      buckets: ['preferences'],
      createdAt: '2026-01-01T00:01:00.000Z',
    };
    const mem = makeMemoryVertex(memPayload, 1);
    const edge = makeHyperedge('source', [vertexRef(doc.vertex)], [vertexRef(mem.vertex)]).edge;
    const step = store1.commitDelta(
      'user:1',
      buildMemoryDah(
        [
          { vertex: doc.vertex, payload: docPayload },
          { vertex: mem.vertex, payload: memPayload },
        ],
        [edge],
      ),
    );
    store1.indexDocumentChunks(
      'user:1',
      doc.vidHex,
      'doc-1',
      ['User prefers dark mode and compact Markdown tables.'],
    );
    store1.close();

    // Reopen from disk and verify exact DAH root + FTS5 recall
    const store2 = new MemoryStore(dbPath);
    const stats = store2.stats('user:1');
    expect(stats.root).toBe(step.nextRoot);
    expect(stats.documents).toBe(1);
    expect(stats.memories).toBe(1);
    expect(stats.edges).toBe(1);
    expect(stats.steps).toBe(1);

    const memHits = store2.searchMemoriesFts(['user:1'], 'Markdown tables', 5);
    expect(memHits.map((h) => h.vid)).toContain(mem.vidHex);

    const chunkHits = store2.searchChunksFts(['user:1'], 'dark mode', 5);
    expect(chunkHits.length).toBe(1);
    expect(chunkHits[0]!.docVid).toBe(doc.vidHex);
    store2.close();
  });

  it('forms composite G_user ⊔ G_channel views via loadComposite', () => {
    const store = new MemoryStore(tempDbPath());
    const userPayload: DocumentPayload = {
      kind: 'document',
      namespace: 'user:1',
      docId: 'u1',
      content: 'User likes Rust',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const userDoc = makeDocumentVertex(userPayload);
    const chanPayload: DocumentPayload = {
      kind: 'document',
      namespace: 'channel:99',
      docId: 'c1',
      content: 'Channel discusses disco- fleet deployments',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const chanDoc = makeDocumentVertex(chanPayload);

    store.commitDelta('user:1', buildMemoryDah([{ vertex: userDoc.vertex, payload: userPayload }], []));
    store.commitDelta('channel:99', buildMemoryDah([{ vertex: chanDoc.vertex, payload: chanPayload }], []));

    const composite = store.loadComposite(['user:1', 'channel:99']);
    expect(composite.payloads.size).toBe(2);
    expect(composite.payloads.has(userDoc.vidHex)).toBe(true);
    expect(composite.payloads.has(chanDoc.vidHex)).toBe(true);
    store.close();
  });

  it('sanitizes arbitrary punctuation into safe FTS5 queries', () => {
    expect(buildFtsQuery('hello "world" (test): foo*bar!')).toBe('"hello" OR "world" OR "test" OR "foo" OR "bar"');
    expect(buildFtsQuery('   !!!   ')).toBeNull();
  });
});

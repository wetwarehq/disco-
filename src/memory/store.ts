import { DatabaseSync } from 'node:sqlite';
import { blake3 } from '../ledger/blake3.js';
import { eid, vid, type Digest, type Edge, type Ref, type Vertex } from '../ledger/git1.js';
import {
  buildMemoryDah,
  canonicalJson,
  createEmptyMemoryDah,
  joinMemoryDah,
  normalizeNamespace,
  stepMemoryDah,
  type MemoryDahStepResult,
} from './dah.js';
import type { MemoryDahState, MemoryVertexPayload } from './types.js';

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

function fromHex(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, 'hex'));
}

/**
 * Convert arbitrary user text into a safe FTS5 MATCH expression (OR-joined quoted tokens)
 * so punctuation, operators, or quotes never cause SQLite FTS5 syntax errors.
 */
export function buildFtsQuery(raw: string): string | null {
  const tokens = raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .slice(0, 16);
  if (tokens.length === 0) return null;
  const unique = [...new Set(tokens)];
  return unique.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
}

export interface DreamQueueItem {
  id: number;
  namespace: string;
  docVid: string;
}

export interface MemoryFtsHit {
  namespace: string;
  vid: string;
  score: number;
}

export interface ChunkFtsHit {
  namespace: string;
  docVid: string;
  docId: string;
  chunkIndex: number;
  text: string;
  score: number;
}

export class MemoryStore {
  private db: DatabaseSync;
  private digest: Digest;

  constructor(path: string, digest: Digest = blake3) {
    this.digest = digest;
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_vertices (
        namespace TEXT NOT NULL,
        vid TEXT NOT NULL,
        id TEXT NOT NULL,
        rank INTEGER NOT NULL,
        payload_hash TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (namespace, vid)
      );
      CREATE INDEX IF NOT EXISTS memory_vertices_ns_kind ON memory_vertices(namespace, kind);
      CREATE INDEX IF NOT EXISTS memory_vertices_ns_id ON memory_vertices(namespace, id);

      CREATE TABLE IF NOT EXISTS memory_edges (
        namespace TEXT NOT NULL,
        eid TEXT NOT NULL,
        label TEXT NOT NULL,
        src_json TEXT NOT NULL,
        tgt_json TEXT NOT NULL,
        proof TEXT NOT NULL,
        PRIMARY KEY (namespace, eid)
      );
      CREATE INDEX IF NOT EXISTS memory_edges_ns_label ON memory_edges(namespace, label);

      CREATE TABLE IF NOT EXISTS memory_steps (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        namespace TEXT NOT NULL,
        prev_root TEXT NOT NULL,
        delta_root TEXT NOT NULL,
        next_root TEXT NOT NULL,
        step_hex TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE INDEX IF NOT EXISTS memory_steps_ns ON memory_steps(namespace, seq DESC);

      CREATE TABLE IF NOT EXISTS memory_chunks (
        namespace TEXT NOT NULL,
        doc_vid TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        text TEXT NOT NULL,
        PRIMARY KEY (namespace, doc_vid, chunk_index)
      );

      CREATE TABLE IF NOT EXISTS memory_dream_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        namespace TEXT NOT NULL,
        doc_vid TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        error TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE INDEX IF NOT EXISTS memory_dream_queue_status ON memory_dream_queue(status, namespace, id);

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        namespace UNINDEXED,
        vid UNINDEXED,
        memory,
        buckets
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        namespace UNINDEXED,
        doc_vid UNINDEXED,
        doc_id UNINDEXED,
        chunk_index UNINDEXED,
        text
      );
    `);
    this.db.exec("UPDATE memory_dream_queue SET status = 'queued', updated_at = unixepoch() WHERE status = 'running'");
  }

  close(): void {
    this.db.close();
  }

  listNamespaces(): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT namespace FROM memory_vertices ORDER BY namespace')
      .all() as { namespace: string }[];
    return rows.map((r) => r.namespace);
  }

  findLatestDocumentRank(namespace: string, docId: string): number | null {
    const ns = normalizeNamespace(namespace);
    const rows = this.db
      .prepare("SELECT rank, payload_json FROM memory_vertices WHERE namespace = ? AND kind = 'document'")
      .all(ns) as { rank: number; payload_json: string }[];
    let maxRank: number | null = null;
    for (const row of rows) {
      const payload = JSON.parse(row.payload_json) as MemoryVertexPayload;
      if (payload.kind === 'document' && payload.docId === docId) {
        if (maxRank === null || row.rank > maxRank) maxRank = row.rank;
      }
    }
    return maxRank;
  }

  loadNamespace(namespace: string): MemoryDahState {
    const ns = normalizeNamespace(namespace);
    const vertexRows = this.db
      .prepare(
        'SELECT vid, id, rank, payload_hash, payload_json FROM memory_vertices WHERE namespace = ? ORDER BY vid',
      )
      .all(ns) as {
      vid: string;
      id: string;
      rank: number;
      payload_hash: string;
      payload_json: string;
    }[];

    if (vertexRows.length === 0) return createEmptyMemoryDah(this.digest);

    const edgeRows = this.db
      .prepare('SELECT label, src_json, tgt_json, proof FROM memory_edges WHERE namespace = ? ORDER BY eid')
      .all(ns) as {
      label: string;
      src_json: string;
      tgt_json: string;
      proof: string;
    }[];

    const vertices: { vertex: Vertex; payload: MemoryVertexPayload }[] = vertexRows.map((row) => ({
      vertex: {
        id: row.id,
        rank: row.rank,
        payload: fromHex(row.payload_hash),
      },
      payload: JSON.parse(row.payload_json) as MemoryVertexPayload,
    }));

    const parseRefs = (json: string): Ref[] => {
      const items = JSON.parse(json) as { vid: string; rank: number }[];
      return items.map((item) => ({ vid: fromHex(item.vid), rank: item.rank }));
    };

    const edges: Edge[] = edgeRows.map((row) => ({
      label: row.label,
      src: parseRefs(row.src_json),
      tgt: parseRefs(row.tgt_json),
      proof: fromHex(row.proof),
    }));

    return buildMemoryDah(vertices, edges, this.digest);
  }

  /**
   * Form a composite read view `G_1 ⊔ G_2 ⊔ ...` across multiple namespaces via semilattice join.
   */
  loadComposite(namespaces: string[]): MemoryDahState {
    let acc = createEmptyMemoryDah(this.digest);
    const seen = new Set<string>();
    for (const raw of namespaces) {
      const ns = normalizeNamespace(raw);
      if (seen.has(ns)) continue;
      seen.add(ns);
      const part = this.loadNamespace(ns);
      if (part.graph.vertices.length > 0 || part.graph.edges.length > 0) {
        acc = joinMemoryDah(acc, part, this.digest);
      }
    }
    return acc;
  }

  /**
   * Atomically validate and commit `G_next = G_prev ⊔ Δ` for a namespace.
   */
  commitDelta(namespace: string, delta: MemoryDahState): MemoryDahStepResult {
    const ns = normalizeNamespace(namespace);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prev = this.loadNamespace(ns);
      const result = stepMemoryDah(prev, delta, this.digest);

      const insertVertex = this.db.prepare(
        `INSERT OR IGNORE INTO memory_vertices
         (namespace, vid, id, rank, payload_hash, kind, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertFts = this.db.prepare(
        'INSERT INTO memories_fts (namespace, vid, memory, buckets) VALUES (?, ?, ?, ?)',
      );

      for (const vertex of delta.graph.vertices) {
        const vidHex = hex(vid(vertex, this.digest));
        const payload = delta.payloads.get(vidHex);
        if (!payload) continue;
        const info = insertVertex.run(
          ns,
          vidHex,
          vertex.id,
          vertex.rank,
          hex(vertex.payload),
          payload.kind,
          canonicalJson(payload),
          payload.createdAt,
        );
        if (info.changes > 0 && payload.kind === 'memory') {
          insertFts.run(ns, vidHex, payload.memory, payload.buckets.join(' '));
        }
      }

      const insertEdge = this.db.prepare(
        `INSERT OR IGNORE INTO memory_edges
         (namespace, eid, label, src_json, tgt_json, proof)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const edge of delta.graph.edges) {
        const eidHex = hex(eid(edge, this.digest));
        const srcJson = JSON.stringify(edge.src.map((r) => ({ vid: hex(r.vid), rank: r.rank })));
        const tgtJson = JSON.stringify(edge.tgt.map((r) => ({ vid: hex(r.vid), rank: r.rank })));
        insertEdge.run(ns, eidHex, edge.label, srcJson, tgtJson, hex(edge.proof));
      }

      if (result.nextRoot !== result.previousRoot) {
        this.db
          .prepare(
            `INSERT INTO memory_steps (namespace, prev_root, delta_root, next_root, step_hex)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(ns, result.previousRoot, result.deltaRoot, result.nextRoot, result.stepHex);
      }

      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  indexDocumentChunks(namespace: string, docVid: string, docId: string, chunks: string[]): number {
    const ns = normalizeNamespace(namespace);
    let inserted = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const insertChunk = this.db.prepare(
        `INSERT OR IGNORE INTO memory_chunks (namespace, doc_vid, doc_id, chunk_index, text)
         VALUES (?, ?, ?, ?, ?)`,
      );
      const insertFts = this.db.prepare(
        `INSERT INTO chunks_fts (namespace, doc_vid, doc_id, chunk_index, text)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (let i = 0; i < chunks.length; i += 1) {
        const text = chunks[i]!;
        const info = insertChunk.run(ns, docVid, docId, i, text);
        if (info.changes > 0) {
          insertFts.run(ns, docVid, docId, i, text);
          inserted += 1;
        }
      }
      this.db.exec('COMMIT');
      return inserted;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  searchMemoriesFts(namespaces: string[], query: string, limit = 20): MemoryFtsHit[] {
    const ftsQuery = buildFtsQuery(query);
    if (!ftsQuery || namespaces.length === 0) return [];
    const normalized = [...new Set(namespaces.map(normalizeNamespace))];
    const placeholders = normalized.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT namespace, vid, bm25(memories_fts) AS rank
         FROM memories_fts
         WHERE memories_fts MATCH ? AND namespace IN (${placeholders})
         ORDER BY rank
         LIMIT ?`,
      )
      .all(ftsQuery, ...normalized, limit) as { namespace: string; vid: string; rank: number }[];
    return rows.map((row) => ({
      namespace: row.namespace,
      vid: row.vid,
      // SQLite bm25() returns negative scores where more negative = better match.
      score: 1 / (1 + Math.exp(row.rank)),
    }));
  }

  searchChunksFts(namespaces: string[], query: string, limit = 20): ChunkFtsHit[] {
    const ftsQuery = buildFtsQuery(query);
    if (!ftsQuery || namespaces.length === 0) return [];
    const normalized = [...new Set(namespaces.map(normalizeNamespace))];
    const placeholders = normalized.map(() => '?').join(', ');
    const fetchLimit = limit * normalized.length;
    const rows = this.db
      .prepare(
        `SELECT namespace, doc_vid, doc_id, chunk_index, text, bm25(chunks_fts) AS rank
         FROM chunks_fts
         WHERE chunks_fts MATCH ? AND namespace IN (${placeholders})
         ORDER BY rank
         LIMIT ?`,
      )
      .all(ftsQuery, ...normalized, fetchLimit) as {
      namespace: string;
      doc_vid: string;
      doc_id: string;
      chunk_index: number;
      text: string;
      rank: number;
    }[];
    const seen = new Set<string>();
    const deduped: ChunkFtsHit[] = [];
    for (const row of rows) {
      const key = `${row.doc_vid}:${row.chunk_index}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push({
        namespace: row.namespace,
        docVid: row.doc_vid,
        docId: row.doc_id,
        chunkIndex: row.chunk_index,
        text: row.text,
        score: 1 / (1 + Math.exp(row.rank)),
      });
      if (deduped.length >= limit) break;
    }
    return deduped;
  }

  enqueueDream(namespace: string, docVid: string): number {
    const ns = normalizeNamespace(namespace);
    const info = this.db
      .prepare("INSERT INTO memory_dream_queue (namespace, doc_vid, status) VALUES (?, ?, 'queued')")
      .run(ns, docVid);
    return Number(info.lastInsertRowid);
  }

  claimPendingDreams(namespace?: string, limit = 8): DreamQueueItem[] {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = (
        namespace
          ? this.db
              .prepare(
                "SELECT id, namespace, doc_vid FROM memory_dream_queue WHERE status = 'queued' AND namespace = ? ORDER BY id LIMIT ?",
              )
              .all(normalizeNamespace(namespace), limit)
          : this.db
              .prepare(
                "SELECT id, namespace, doc_vid FROM memory_dream_queue WHERE status = 'queued' ORDER BY id LIMIT ?",
              )
              .all(limit)
      ) as { id: number; namespace: string; doc_vid: string }[];

      const update = this.db.prepare(
        "UPDATE memory_dream_queue SET status = 'running', updated_at = unixepoch() WHERE id = ?",
      );
      for (const row of rows) update.run(row.id);
      this.db.exec('COMMIT');
      return rows.map((r) => ({ id: r.id, namespace: r.namespace, docVid: r.doc_vid }));
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  completeDream(id: number, status: 'done' | 'failed', error?: string): void {
    this.db
      .prepare('UPDATE memory_dream_queue SET status = ?, error = ?, updated_at = unixepoch() WHERE id = ?')
      .run(status, error ?? null, id);
  }

  stats(namespace?: string): {
    namespaces: number;
    documents: number;
    memories: number;
    tombstones: number;
    edges: number;
    steps: number;
    pendingDreams: number;
    root: string | null;
  } {
    if (namespace) {
      const ns = normalizeNamespace(namespace);
      const state = this.loadNamespace(ns);
      const counts = this.db
        .prepare('SELECT kind, COUNT(*) AS n FROM memory_vertices WHERE namespace = ? GROUP BY kind')
        .all(ns) as { kind: string; n: number }[];
      const byKind = new Map(counts.map((c) => [c.kind, c.n]));
      const edges = (
        this.db.prepare('SELECT COUNT(*) AS n FROM memory_edges WHERE namespace = ?').get(ns) as { n: number }
      ).n;
      const steps = (
        this.db.prepare('SELECT COUNT(*) AS n FROM memory_steps WHERE namespace = ?').get(ns) as { n: number }
      ).n;
      const pendingDreams = (
        this.db
          .prepare("SELECT COUNT(*) AS n FROM memory_dream_queue WHERE namespace = ? AND status = 'queued'")
          .get(ns) as { n: number }
      ).n;
      return {
        namespaces: state.graph.vertices.length > 0 ? 1 : 0,
        documents: byKind.get('document') ?? 0,
        memories: byKind.get('memory') ?? 0,
        tombstones: byKind.get('tombstone') ?? 0,
        edges,
        steps,
        pendingDreams,
        root: state.root,
      };
    }

    const namespaces = this.listNamespaces().length;
    const counts = this.db
      .prepare('SELECT kind, COUNT(*) AS n FROM memory_vertices GROUP BY kind')
      .all() as { kind: string; n: number }[];
    const byKind = new Map(counts.map((c) => [c.kind, c.n]));
    const edges = (this.db.prepare('SELECT COUNT(*) AS n FROM memory_edges').get() as { n: number }).n;
    const steps = (this.db.prepare('SELECT COUNT(*) AS n FROM memory_steps').get() as { n: number }).n;
    const pendingDreams = (
      this.db.prepare("SELECT COUNT(*) AS n FROM memory_dream_queue WHERE status = 'queued'").get() as { n: number }
    ).n;
    return {
      namespaces,
      documents: byKind.get('document') ?? 0,
      memories: byKind.get('memory') ?? 0,
      tombstones: byKind.get('tombstone') ?? 0,
      edges,
      steps,
      pendingDreams,
      root: null,
    };
  }
}

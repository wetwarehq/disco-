import { DatabaseSync } from 'node:sqlite';
import type { Edge, Graph, Ref, Vertex } from '../ledger/git1.js';
import type { ContextAtom, SheafScope, ThreadStalk } from './types.js';

interface SerializedGraph {
  vertices: Array<{ id: string; rank: number; payload: string }>;
  edges: Array<{
    label: string;
    src: Array<{ vid: string; rank: number }>;
    tgt: Array<{ vid: string; rank: number }>;
    proof: string;
  }>;
}

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

function serializeGraph(graph: Graph): string {
  const payload: SerializedGraph = {
    vertices: graph.vertices.map((v) => ({ id: v.id, rank: v.rank, payload: toHex(v.payload) })),
    edges: graph.edges.map((e) => ({
      label: e.label,
      src: e.src.map((r) => ({ vid: toHex(r.vid), rank: r.rank })),
      tgt: e.tgt.map((r) => ({ vid: toHex(r.vid), rank: r.rank })),
      proof: toHex(e.proof),
    })),
  };
  return JSON.stringify(payload);
}

function deserializeGraph(raw: string): Graph {
  const parsed = JSON.parse(raw) as SerializedGraph;
  const vertices: Vertex[] = (parsed.vertices ?? []).map((v) => ({
    id: v.id,
    rank: v.rank,
    payload: fromHex(v.payload),
  }));
  const edges: Edge[] = (parsed.edges ?? []).map((e) => ({
    label: e.label,
    src: e.src.map((r): Ref => ({ vid: fromHex(r.vid), rank: r.rank })),
    tgt: e.tgt.map((r): Ref => ({ vid: fromHex(r.vid), rank: r.rank })),
    proof: fromHex(e.proof),
  }));
  return { vertices, edges };
}

function float32ToBuffer(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

function bufferToFloat32(buf: Uint8Array | null | undefined): Float32Array | null {
  if (!buf || buf.byteLength === 0 || buf.byteLength % 4 !== 0) return null;
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return new Float32Array(copy.buffer);
}

function canonicalPairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

interface StalkRow {
  thread_key: string;
  guild_id: string;
  parent_channel_id: string;
  thread_id: string;
  bot: string;
  title: string;
  graph_json: string;
  root_hex: string;
  atoms_json: string;
  nomenclature_json: string;
  prose_hash: string;
  embedding_model?: string | null;
  embedding: Uint8Array | null;
  stalk: Uint8Array;
  updated_at: number;
}

function rowToStalk(row: StalkRow): ThreadStalk {
  return {
    threadKey: row.thread_key,
    guildId: row.guild_id,
    parentChannelId: row.parent_channel_id,
    threadId: row.thread_id,
    bot: row.bot,
    title: row.title,
    graph: deserializeGraph(row.graph_json),
    rootHex: row.root_hex,
    atoms: JSON.parse(row.atoms_json) as ContextAtom[],
    nomenclature: JSON.parse(row.nomenclature_json) as string[],
    proseHash: row.prose_hash,
    embeddingModel: row.embedding_model ?? null,
    embedding: bufferToFloat32(row.embedding),
    stalk: bufferToFloat32(row.stalk) ?? new Float32Array(0),
    updatedAt: row.updated_at,
  };
}

export class SheafStore {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS thread_stalks (
        thread_key TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        parent_channel_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        bot TEXT NOT NULL,
        title TEXT NOT NULL,
        graph_json TEXT NOT NULL,
        root_hex TEXT NOT NULL,
        atoms_json TEXT NOT NULL,
        nomenclature_json TEXT NOT NULL,
        prose_hash TEXT NOT NULL,
        embedding_model TEXT,
        embedding BLOB,
        stalk BLOB NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sheaf_guild_updated
        ON thread_stalks (guild_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sheaf_channel_updated
        ON thread_stalks (guild_id, parent_channel_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS embedding_cache (
        prose_hash TEXT NOT NULL,
        model TEXT NOT NULL,
        embedding BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (prose_hash, model)
      );
      CREATE TABLE IF NOT EXISTS sheaf_unlinks (
        pair_key TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
    `);
    try {
      this.db.exec('ALTER TABLE thread_stalks ADD COLUMN embedding_model TEXT');
    } catch {
      // Column already exists on fresh or migrated DBs.
    }
  }

  upsertStalk(stalk: ThreadStalk): void {
    this.db
      .prepare(
        `INSERT INTO thread_stalks (
          thread_key, guild_id, parent_channel_id, thread_id, bot, title,
          graph_json, root_hex, atoms_json, nomenclature_json, prose_hash,
          embedding_model, embedding, stalk, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(thread_key) DO UPDATE SET
          guild_id = excluded.guild_id,
          parent_channel_id = excluded.parent_channel_id,
          thread_id = excluded.thread_id,
          bot = excluded.bot,
          title = excluded.title,
          graph_json = excluded.graph_json,
          root_hex = excluded.root_hex,
          atoms_json = excluded.atoms_json,
          nomenclature_json = excluded.nomenclature_json,
          prose_hash = excluded.prose_hash,
          embedding_model = excluded.embedding_model,
          embedding = excluded.embedding,
          stalk = excluded.stalk,
          updated_at = excluded.updated_at`,
      )
      .run(
        stalk.threadKey,
        stalk.guildId,
        stalk.parentChannelId,
        stalk.threadId,
        stalk.bot,
        stalk.title,
        serializeGraph(stalk.graph),
        stalk.rootHex,
        JSON.stringify(stalk.atoms),
        JSON.stringify(stalk.nomenclature),
        stalk.proseHash,
        stalk.embeddingModel ?? null,
        stalk.embedding ? float32ToBuffer(stalk.embedding) : null,
        float32ToBuffer(stalk.stalk),
        stalk.updatedAt,
      );
  }

  getStalk(threadKey: string): ThreadStalk | null {
    const row = this.db
      .prepare('SELECT * FROM thread_stalks WHERE thread_key = ?')
      .get(threadKey) as StalkRow | undefined;
    return row ? rowToStalk(row) : null;
  }

  findByThreadId(threadId: string, guildId?: string): ThreadStalk | null {
    const row = guildId
      ? (this.db
          .prepare('SELECT * FROM thread_stalks WHERE thread_id = ? AND guild_id = ? ORDER BY updated_at DESC LIMIT 1')
          .get(threadId, guildId) as StalkRow | undefined)
      : (this.db
          .prepare('SELECT * FROM thread_stalks WHERE thread_id = ? ORDER BY updated_at DESC LIMIT 1')
          .get(threadId) as StalkRow | undefined);
    return row ? rowToStalk(row) : null;
  }

  listCandidates(opts: {
    guildId: string;
    parentChannelId: string;
    scope: SheafScope;
    limit: number;
    minUpdatedAt: number;
  }): ThreadStalk[] {
    const rows =
      opts.scope === 'guild'
        ? (this.db
            .prepare(
              `SELECT * FROM thread_stalks
               WHERE guild_id = ? AND updated_at >= ?
               ORDER BY updated_at DESC LIMIT ?`,
            )
            .all(opts.guildId, opts.minUpdatedAt, opts.limit) as unknown as StalkRow[])
        : (this.db
            .prepare(
              `SELECT * FROM thread_stalks
               WHERE guild_id = ? AND parent_channel_id = ? AND updated_at >= ?
               ORDER BY updated_at DESC LIMIT ?`,
            )
            .all(opts.guildId, opts.parentChannelId, opts.minUpdatedAt, opts.limit) as unknown as StalkRow[]);
    return rows.map(rowToStalk);
  }

  getCachedEmbedding(proseHash: string, model: string): Float32Array | null {
    const row = this.db
      .prepare('SELECT embedding FROM embedding_cache WHERE prose_hash = ? AND model = ?')
      .get(proseHash, model) as { embedding: Uint8Array } | undefined;
    return bufferToFloat32(row?.embedding);
  }

  putCachedEmbedding(proseHash: string, model: string, vec: Float32Array, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO embedding_cache (prose_hash, model, embedding, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(prose_hash, model) DO UPDATE SET
           embedding = excluded.embedding,
           updated_at = excluded.updated_at`,
      )
      .run(proseHash, model, float32ToBuffer(vec), now);
  }

  unlink(keyA: string, keyB: string, now = Date.now()): void {
    this.db
      .prepare('INSERT OR REPLACE INTO sheaf_unlinks (pair_key, created_at) VALUES (?, ?)')
      .run(canonicalPairKey(keyA, keyB), now);
  }

  isUnlinked(keyA: string, keyB: string): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM sheaf_unlinks WHERE pair_key = ?')
      .get(canonicalPairKey(keyA, keyB));
    return row !== undefined;
  }

  pruneOlderThan(minUpdatedAt: number): number {
    const result = this.db.prepare('DELETE FROM thread_stalks WHERE updated_at < ?').run(minUpdatedAt);
    return Number(result.changes);
  }

  close(): void {
    this.db.close();
  }
}

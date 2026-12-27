import { DatabaseSync } from 'node:sqlite';
import { decodeFloat32, encodeFloat32 } from '../tools/openrouter-embeddings.js';
import { buildThreadGraph, filterActiveAtoms } from './kernel.js';
import type { SheafAtom, SheafAtomKind, SheafEdge, SheafScope, SheafTension, ThreadStalk } from './types.js';

interface StalkRow {
  thread_id: string;
  guild_id: string;
  parent_channel_id: string;
  discord_thread_id: string | null;
  label: string;
  root_hex: string;
  nomenclature_json: string;
  prose: string;
  prose_hash: string;
  embedding: Uint8Array | null;
  next_rank: number;
  updated_at: number;
}

interface AtomRow {
  vid_hex: string;
  thread_id: string;
  atom_id: string;
  kind: string;
  topic: string;
  text: string;
  nomenclature_json: string;
  prose: string;
  rank: number;
  payload_hex: string;
  supersedes_json: string;
  created_at: number;
}

interface EdgeRow {
  source_thread_id: string;
  target_thread_id: string;
  lattice_score: number;
  embedding_score: number;
  kernel_score: number;
  shared_nomenclature_json: string;
  shared_topics_json: string;
  tensions_json: string;
  blocked: number;
  updated_at: number;
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class SheafStore {
  private db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS thread_stalks (
        thread_id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        parent_channel_id TEXT NOT NULL,
        discord_thread_id TEXT,
        label TEXT NOT NULL,
        root_hex TEXT NOT NULL,
        nomenclature_json TEXT NOT NULL,
        prose TEXT NOT NULL,
        prose_hash TEXT NOT NULL,
        embedding BLOB,
        next_rank INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sheaf_stalks_guild_channel
        ON thread_stalks (guild_id, parent_channel_id, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_sheaf_stalks_guild_updated
        ON thread_stalks (guild_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS thread_atoms (
        vid_hex TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        atom_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        topic TEXT NOT NULL,
        text TEXT NOT NULL,
        nomenclature_json TEXT NOT NULL,
        prose TEXT NOT NULL,
        rank INTEGER NOT NULL,
        payload_hex TEXT NOT NULL,
        supersedes_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sheaf_atoms_thread
        ON thread_atoms (thread_id, rank ASC, created_at ASC);

      CREATE TABLE IF NOT EXISTS sheaf_edges (
        source_thread_id TEXT NOT NULL,
        target_thread_id TEXT NOT NULL,
        lattice_score REAL NOT NULL,
        embedding_score REAL NOT NULL,
        kernel_score REAL NOT NULL,
        shared_nomenclature_json TEXT NOT NULL,
        shared_topics_json TEXT NOT NULL,
        tensions_json TEXT NOT NULL,
        blocked INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (source_thread_id, target_thread_id)
      );

      CREATE INDEX IF NOT EXISTS idx_sheaf_edges_source ON sheaf_edges (source_thread_id);
      CREATE INDEX IF NOT EXISTS idx_sheaf_edges_target ON sheaf_edges (target_thread_id);

      CREATE TABLE IF NOT EXISTS embedding_cache (
        cache_key TEXT PRIMARY KEY,
        embedding BLOB NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  getNextRank(threadId: string): number {
    const row = this.db.prepare('SELECT next_rank FROM thread_stalks WHERE thread_id = ?').get(threadId) as
      | { next_rank: number }
      | undefined;
    return row ? Math.max(1, row.next_rank) : 1;
  }

  getAtoms(threadId: string): SheafAtom[] {
    const rows = this.db
      .prepare('SELECT * FROM thread_atoms WHERE thread_id = ? ORDER BY rank ASC, created_at ASC')
      .all(threadId) as unknown as AtomRow[];
    return rows.map((row) => {
      const supersedes = parseJson<string[]>(row.supersedes_json, []);
      return {
        id: row.atom_id,
        threadId: row.thread_id,
        kind: row.kind as SheafAtomKind,
        topic: row.topic,
        text: row.text,
        nomenclature: parseJson<string[]>(row.nomenclature_json, []),
        prose: row.prose,
        rank: row.rank,
        createdAt: row.created_at,
        vidHex: row.vid_hex,
        payloadHex: row.payload_hex,
        ...(supersedes.length ? { supersedes } : {}),
      };
    });
  }

  insertAtoms(atoms: readonly SheafAtom[]): void {
    if (atoms.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO thread_atoms (
        vid_hex, thread_id, atom_id, kind, topic, text,
        nomenclature_json, prose, rank, payload_hex, supersedes_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const atom of atoms) {
      stmt.run(
        atom.vidHex,
        atom.threadId,
        atom.id,
        atom.kind,
        atom.topic,
        atom.text,
        JSON.stringify(atom.nomenclature),
        atom.prose,
        atom.rank,
        atom.payloadHex,
        JSON.stringify(atom.supersedes ?? []),
        atom.createdAt,
      );
    }
  }

  upsertStalk(stalk: {
    threadId: string;
    guildId: string;
    parentChannelId: string;
    discordThreadId: string | null;
    label: string;
    rootHex: string;
    nomenclature: string[];
    prose: string;
    proseHash: string;
    embedding: Float32Array | null;
    nextRank: number;
    updatedAt: number;
  }): void {
    this.db
      .prepare(`
        INSERT INTO thread_stalks (
          thread_id, guild_id, parent_channel_id, discord_thread_id, label,
          root_hex, nomenclature_json, prose, prose_hash, embedding, next_rank, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET
          label = excluded.label,
          root_hex = excluded.root_hex,
          nomenclature_json = excluded.nomenclature_json,
          prose = excluded.prose,
          prose_hash = excluded.prose_hash,
          embedding = excluded.embedding,
          next_rank = excluded.next_rank,
          updated_at = excluded.updated_at
      `)
      .run(
        stalk.threadId,
        stalk.guildId,
        stalk.parentChannelId,
        stalk.discordThreadId,
        stalk.label,
        stalk.rootHex,
        JSON.stringify(stalk.nomenclature),
        stalk.prose,
        stalk.proseHash,
        stalk.embedding ? encodeFloat32(stalk.embedding) : null,
        stalk.nextRank,
        stalk.updatedAt,
      );
  }

  private hydrateStalk(row: StalkRow, includeGraph = true): ThreadStalk {
    const allAtoms = this.getAtoms(row.thread_id);
    const built = includeGraph
      ? buildThreadGraph(row.thread_id, row.guild_id, row.parent_channel_id, allAtoms)
      : {
          graph: { vertices: [], edges: [] },
          rootHex: row.root_hex,
          activeAtoms: filterActiveAtoms(allAtoms),
        };
    return {
      threadId: row.thread_id,
      guildId: row.guild_id,
      parentChannelId: row.parent_channel_id,
      discordThreadId: row.discord_thread_id,
      label: row.label,
      graph: built.graph,
      rootHex: built.rootHex,
      atoms: built.activeAtoms,
      nomenclature: parseJson<string[]>(row.nomenclature_json, []),
      prose: row.prose,
      proseHash: row.prose_hash,
      embedding: row.embedding ? decodeFloat32(row.embedding) : null,
      updatedAt: row.updated_at,
    };
  }

  getThreadGraph(threadId: string, guildId: string, parentChannelId: string) {
    const allAtoms = this.getAtoms(threadId);
    return buildThreadGraph(threadId, guildId, parentChannelId, allAtoms).graph;
  }

  getStalk(threadId: string, includeGraph = true): ThreadStalk | null {
    const row = this.db.prepare('SELECT * FROM thread_stalks WHERE thread_id = ?').get(threadId) as
      | StalkRow
      | undefined;
    return row ? this.hydrateStalk(row, includeGraph) : null;
  }

  listCandidateStalks(params: {
    guildId: string;
    parentChannelId: string;
    scope: SheafScope;
    excludeThreadId: string;
    minUpdatedAt: number;
    limit?: number;
  }): ThreadStalk[] {
    const limit = params.limit ?? 200;
    const rows = (
      params.scope === 'channel'
        ? this.db
            .prepare(`
              SELECT * FROM thread_stalks
              WHERE guild_id = ? AND parent_channel_id = ? AND thread_id != ? AND updated_at >= ?
              ORDER BY updated_at DESC
              LIMIT ?
            `)
            .all(params.guildId, params.parentChannelId, params.excludeThreadId, params.minUpdatedAt, limit)
        : this.db
            .prepare(`
              SELECT * FROM thread_stalks
              WHERE guild_id = ? AND thread_id != ? AND updated_at >= ?
              ORDER BY updated_at DESC
              LIMIT ?
            `)
            .all(params.guildId, params.excludeThreadId, params.minUpdatedAt, limit)
    ) as unknown as StalkRow[];
    return rows.map((row) => this.hydrateStalk(row, false));
  }

  upsertEdge(edge: SheafEdge): void {
    const [source, target] =
      edge.sourceThreadId <= edge.targetThreadId
        ? [edge.sourceThreadId, edge.targetThreadId]
        : [edge.targetThreadId, edge.sourceThreadId];
    this.db
      .prepare(`
        INSERT INTO sheaf_edges (
          source_thread_id, target_thread_id, lattice_score, embedding_score, kernel_score,
          shared_nomenclature_json, shared_topics_json, tensions_json, blocked, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT(source_thread_id, target_thread_id) DO UPDATE SET
          lattice_score = excluded.lattice_score,
          embedding_score = excluded.embedding_score,
          kernel_score = excluded.kernel_score,
          shared_nomenclature_json = excluded.shared_nomenclature_json,
          shared_topics_json = excluded.shared_topics_json,
          tensions_json = excluded.tensions_json,
          updated_at = excluded.updated_at
      `)
      .run(
        source,
        target,
        edge.latticeScore,
        edge.embeddingScore,
        edge.kernelScore,
        JSON.stringify(edge.sharedNomenclature),
        JSON.stringify(edge.sharedTopics),
        JSON.stringify(edge.tensions),
        edge.updatedAt,
      );
  }

  blockEdge(threadA: string, threadB: string, now = Date.now()): void {
    const [source, target] = threadA <= threadB ? [threadA, threadB] : [threadB, threadA];
    this.db
      .prepare(`
        INSERT INTO sheaf_edges (
          source_thread_id, target_thread_id, lattice_score, embedding_score, kernel_score,
          shared_nomenclature_json, shared_topics_json, tensions_json, blocked, updated_at
        ) VALUES (?, ?, 0, 0, 0, '[]', '[]', '[]', 1, ?)
        ON CONFLICT(source_thread_id, target_thread_id) DO UPDATE SET
          blocked = 1,
          updated_at = excluded.updated_at
      `)
      .run(source, target, now);
  }

  isEdgeBlocked(threadA: string, threadB: string): boolean {
    const [source, target] = threadA <= threadB ? [threadA, threadB] : [threadB, threadA];
    const row = this.db
      .prepare('SELECT blocked FROM sheaf_edges WHERE source_thread_id = ? AND target_thread_id = ?')
      .get(source, target) as { blocked: number } | undefined;
    return row?.blocked === 1;
  }

  listEdgesForThread(threadId: string): SheafEdge[] {
    const rows = this.db
      .prepare(`
        SELECT * FROM sheaf_edges
        WHERE (source_thread_id = ? OR target_thread_id = ?) AND blocked = 0
        ORDER BY kernel_score DESC
      `)
      .all(threadId, threadId) as unknown as EdgeRow[];
    return rows.map((row) => ({
      sourceThreadId: row.source_thread_id,
      targetThreadId: row.target_thread_id,
      latticeScore: row.lattice_score,
      embeddingScore: row.embedding_score,
      kernelScore: row.kernel_score,
      sharedNomenclature: parseJson<string[]>(row.shared_nomenclature_json, []),
      sharedTopics: parseJson<string[]>(row.shared_topics_json, []),
      tensions: parseJson<SheafTension[]>(row.tensions_json, []),
      updatedAt: row.updated_at,
    }));
  }

  getCachedEmbedding(model: string, proseHash: string): Float32Array | null {
    const row = this.db
      .prepare('SELECT embedding FROM embedding_cache WHERE cache_key = ?')
      .get(`${model}:${proseHash}`) as { embedding: Uint8Array } | undefined;
    return row ? decodeFloat32(row.embedding) : null;
  }

  setCachedEmbedding(model: string, proseHash: string, embedding: Float32Array, now = Date.now()): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO embedding_cache (cache_key, embedding, created_at)
        VALUES (?, ?, ?)
      `)
      .run(`${model}:${proseHash}`, encodeFloat32(embedding), now);
  }

  pruneOlderThan(cutoffMs: number): number {
    const stale = this.db
      .prepare('SELECT thread_id FROM thread_stalks WHERE updated_at < ?')
      .all(cutoffMs) as { thread_id: string }[];
    if (stale.length === 0) return 0;
    for (const row of stale) {
      this.db.prepare('DELETE FROM thread_atoms WHERE thread_id = ?').run(row.thread_id);
      this.db
        .prepare('DELETE FROM sheaf_edges WHERE source_thread_id = ? OR target_thread_id = ?')
        .run(row.thread_id, row.thread_id);
      this.db.prepare('DELETE FROM thread_stalks WHERE thread_id = ?').run(row.thread_id);
    }
    return stale.length;
  }
}

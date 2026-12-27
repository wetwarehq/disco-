import { DatabaseSync } from 'node:sqlite';
import { laneOf, type Envelope } from '../envelope.js';

export interface Job {
  rowid: number;
  envelope: Envelope;
  response: string | null;
  /** Number of response chunks already confirmed sent. */
  sent: number;
}

export interface ExploreThread {
  threadId: string;
  bot: string;
  guildId: string;
  startedBy: string;
  lastActivity: number;
}

const EXPLORE_TTL_MS = 24 * 60 * 60 * 1000;

interface EphemeralJob {
  job: Job;
  lane: string;
  state: 'queued' | 'running' | 'delivering';
  sequence: number;
}

/**
 * Durable queue. States: queued -> running -> delivering -> done | failed.
 * A run interrupted by a crash is failed, never re-executed: the agent may
 * already have written files. An interrupted delivery resumes at `sent`.
 */
export class Queue {
  private db: DatabaseSync;
  private ephemeral = new Map<number, EphemeralJob>();
  private ephemeralIds = new Set<string>();
  private dbSequence = new Map<number, number>();
  private nextSequence = 0;
  private nextEphemeralRowid = -Date.now();

  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(`CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      lane TEXT NOT NULL,
      envelope TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued',
      response TEXT,
      sent INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS jobs_state ON jobs(state, lane);
    CREATE TABLE IF NOT EXISTS explore_threads(
      thread_id TEXT PRIMARY KEY,
      bot TEXT,
      guild_id TEXT,
      started_by TEXT,
      last_activity INTEGER
    );`);
    this.expireExploreThreads();
    const queued = this.db
      .prepare("SELECT rowid FROM jobs WHERE state = 'queued' ORDER BY rowid")
      .all() as { rowid: number }[];
    for (const row of queued) this.assignDbSequence(row.rowid);
  }

  private assignDbSequence(rowid: number): number {
    const existing = this.dbSequence.get(rowid);
    if (existing !== undefined) return existing;
    const sequence = ++this.nextSequence;
    this.dbSequence.set(rowid, sequence);
    return sequence;
  }

  /** Returns false when the message was already enqueued (Discord redelivery). */
  enqueue(e: Envelope): boolean {
    if (e.ephemeral) {
      if (this.ephemeralIds.has(e.id)) return false;
      this.ephemeralIds.add(e.id);
      const rowid = this.nextEphemeralRowid--;
      this.ephemeral.set(rowid, {
        job: { rowid, envelope: e, response: null, sent: 0 },
        lane: laneOf(e),
        state: 'queued',
        sequence: ++this.nextSequence,
      });
      return true;
    }
    const r = this.db
      .prepare('INSERT OR IGNORE INTO jobs (id, lane, envelope) VALUES (?, ?, ?)')
      .run(e.id, laneOf(e), JSON.stringify(e));
    if (r.changes === 1) this.assignDbSequence(Number(r.lastInsertRowid));
    return r.changes === 1;
  }

  /** Claims the oldest queued job whose lane is idle, respecting the fleet cap. */
  claim(cap: number): Job | null {
    return this.transaction((): Job | null => {
      const dbBusy = this.db
        .prepare("SELECT lane FROM jobs WHERE state IN ('running','delivering')")
        .all() as { lane: string }[];
      const memoryBusy = [...this.ephemeral.values()].filter(
        (entry) => entry.state === 'running' || entry.state === 'delivering',
      );
      if (dbBusy.length + memoryBusy.length >= cap) return null;

      const busyLanes = new Set(dbBusy.map((row) => row.lane));
      for (const entry of memoryBusy) busyLanes.add(entry.lane);

      const candidates: (
        | { kind: 'database'; rowid: number; lane: string; sequence: number; envelope: string }
        | { kind: 'ephemeral'; rowid: number; sequence: number; entry: EphemeralJob }
      )[] = [];
      const dbQueued = this.db
        .prepare("SELECT rowid, lane, envelope FROM jobs WHERE state = 'queued' ORDER BY rowid")
        .all() as { rowid: number; lane: string; envelope: string }[];
      for (const row of dbQueued) {
        if (busyLanes.has(row.lane)) continue;
        const sequence = this.assignDbSequence(row.rowid);
        candidates.push({ kind: 'database', ...row, sequence });
      }
      for (const [rowid, entry] of this.ephemeral) {
        if (entry.state === 'queued' && !busyLanes.has(entry.lane)) {
          candidates.push({ kind: 'ephemeral', rowid, sequence: entry.sequence, entry });
        }
      }
      candidates.sort((a, b) => a.sequence - b.sequence);
      const oldest = candidates[0];
      if (!oldest) return null;
      if (oldest.kind === 'ephemeral') {
        oldest.entry.state = 'running';
        return oldest.entry.job;
      }
      this.db.prepare("UPDATE jobs SET state = 'running' WHERE rowid = ?").run(oldest.rowid);
      this.dbSequence.delete(oldest.rowid);
      return {
        rowid: oldest.rowid,
        envelope: JSON.parse(oldest.envelope) as Envelope,
        response: null,
        sent: 0,
      };
    });
  }

  setResponse(rowid: number, response: string): void {
    if (rowid < 0) {
      const entry = this.ephemeral.get(rowid);
      if (entry) {
        entry.state = 'delivering';
        entry.job.response = response;
      }
      return;
    }
    this.db.prepare("UPDATE jobs SET state = 'delivering', response = ? WHERE rowid = ?").run(response, rowid);
  }

  markSent(rowid: number, sent: number): void {
    if (rowid < 0) {
      const entry = this.ephemeral.get(rowid);
      if (entry) entry.job.sent = sent;
      return;
    }
    this.db.prepare('UPDATE jobs SET sent = ? WHERE rowid = ?').run(sent, rowid);
  }

  done(rowid: number): void {
    if (rowid < 0) {
      const entry = this.ephemeral.get(rowid);
      if (entry) this.ephemeralIds.delete(entry.job.envelope.id);
      this.ephemeral.delete(rowid);
      return;
    }
    this.db.prepare("UPDATE jobs SET state = 'done' WHERE rowid = ?").run(rowid);
  }

  fail(rowid: number, error: string): void {
    if (rowid < 0) {
      const entry = this.ephemeral.get(rowid);
      if (entry) this.ephemeralIds.delete(entry.job.envelope.id);
      this.ephemeral.delete(rowid);
      return;
    }
    this.db.prepare("UPDATE jobs SET state = 'failed', error = ? WHERE rowid = ?").run(error, rowid);
  }

  startExploreThread(thread: ExploreThread): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO explore_threads
          (thread_id, bot, guild_id, started_by, last_activity)
          VALUES (?, ?, ?, ?, ?)`,
      )
      .run(thread.threadId, thread.bot, thread.guildId, thread.startedBy, thread.lastActivity);
  }

  getExploreThread(threadId: string, now = Date.now()): ExploreThread | null {
    const row = this.db
      .prepare(
        `SELECT thread_id, bot, guild_id, started_by, last_activity
         FROM explore_threads WHERE thread_id = ?`,
      )
      .get(threadId) as
      | { thread_id: string; bot: string; guild_id: string; started_by: string; last_activity: number }
      | undefined;
    if (!row) return null;
    if (row.last_activity <= now - EXPLORE_TTL_MS) {
      this.stopExploreThread(threadId);
      return null;
    }
    return {
      threadId: row.thread_id,
      bot: row.bot,
      guildId: row.guild_id,
      startedBy: row.started_by,
      lastActivity: row.last_activity,
    };
  }

  touchExploreThread(threadId: string, now = Date.now()): boolean {
    if (!this.getExploreThread(threadId, now)) return false;
    const result = this.db
      .prepare('UPDATE explore_threads SET last_activity = ? WHERE thread_id = ?')
      .run(now, threadId);
    return result.changes === 1;
  }

  stopExploreThread(threadId: string): boolean {
    return this.transaction(() => {
      const result = this.db.prepare('DELETE FROM explore_threads WHERE thread_id = ?').run(threadId);
      this.discardQueuedExplore(threadId);
      return result.changes === 1;
    });
  }

  private discardQueuedExplore(threadId: string): void {
    const rows = this.db
      .prepare("SELECT rowid, envelope FROM jobs WHERE state = 'queued' ORDER BY rowid")
      .all() as { rowid: number; envelope: string }[];
    for (const row of rows) {
      let envelope: Envelope;
      try {
        envelope = JSON.parse(row.envelope) as Envelope;
      } catch {
        continue;
      }
      if (envelope.explore !== true || envelope.threadId !== threadId) continue;
      const result = this.db.prepare("DELETE FROM jobs WHERE rowid = ? AND state = 'queued'").run(row.rowid);
      if (Number(result.changes) === 1) this.dbSequence.delete(row.rowid);
    }
  }

  expireExploreThreads(now = Date.now()): number {
    const result = this.db
      .prepare('DELETE FROM explore_threads WHERE last_activity <= ?')
      .run(now - EXPLORE_TTL_MS);
    return Number(result.changes);
  }

  /** Call once at startup. Returns interrupted runs (now failed) and deliveries to resume. */
  recover(): { interrupted: Job[]; resume: Job[] } {
    const rows = (state: string) =>
      (this.db.prepare('SELECT rowid, envelope, response, sent FROM jobs WHERE state = ? ORDER BY rowid').all(state) as {
        rowid: number;
        envelope: string;
        response: string | null;
        sent: number;
      }[]).map((r) => ({ rowid: r.rowid, envelope: JSON.parse(r.envelope) as Envelope, response: r.response, sent: r.sent }));
    const interrupted = rows('running');
    for (const j of interrupted) this.fail(j.rowid, 'interrupted by restart');
    return { interrupted, resume: rows('delivering') };
  }

  close(): void {
    this.db.close();
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

import { DatabaseSync } from 'node:sqlite';
import { laneOf, type Envelope } from '../envelope.js';

export interface Job {
  rowid: number;
  envelope: Envelope;
  response: string | null;
  /** Number of response chunks already confirmed sent. */
  sent: number;
}

/**
 * Durable queue. States: queued -> running -> delivering -> done | failed.
 * A run interrupted by a crash is failed, never re-executed: the agent may
 * already have written files. An interrupted delivery resumes at `sent`.
 */
export class Queue {
  private db: DatabaseSync;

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
    CREATE INDEX IF NOT EXISTS jobs_state ON jobs(state, lane);`);
  }

  /** Returns false when the message was already enqueued (Discord redelivery). */
  enqueue(e: Envelope): boolean {
    const r = this.db
      .prepare('INSERT OR IGNORE INTO jobs (id, lane, envelope) VALUES (?, ?, ?)')
      .run(e.id, laneOf(e), JSON.stringify(e));
    return r.changes === 1;
  }

  /** Claims the oldest queued job whose lane is idle, respecting the fleet cap. */
  claim(cap: number): Job | null {
    return this.transaction((): Job | null => {
      const busy = this.db.prepare("SELECT count(*) AS n FROM jobs WHERE state IN ('running','delivering')").get() as { n: number };
      if (busy.n >= cap) return null;
      const row = this.db
        .prepare(
          `SELECT rowid, envelope FROM jobs j WHERE state = 'queued'
           AND NOT EXISTS (SELECT 1 FROM jobs b WHERE b.lane = j.lane AND b.state IN ('running','delivering'))
           ORDER BY rowid LIMIT 1`,
        )
        .get() as { rowid: number; envelope: string } | undefined;
      if (!row) return null;
      this.db.prepare("UPDATE jobs SET state = 'running' WHERE rowid = ?").run(row.rowid);
      return { rowid: row.rowid, envelope: JSON.parse(row.envelope) as Envelope, response: null, sent: 0 };
    });
  }

  setResponse(rowid: number, response: string): void {
    this.db.prepare("UPDATE jobs SET state = 'delivering', response = ? WHERE rowid = ?").run(response, rowid);
  }

  markSent(rowid: number, sent: number): void {
    this.db.prepare('UPDATE jobs SET sent = ? WHERE rowid = ?').run(sent, rowid);
  }

  done(rowid: number): void {
    this.db.prepare("UPDATE jobs SET state = 'done' WHERE rowid = ?").run(rowid);
  }

  fail(rowid: number, error: string): void {
    this.db.prepare("UPDATE jobs SET state = 'failed', error = ? WHERE rowid = ?").run(error, rowid);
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

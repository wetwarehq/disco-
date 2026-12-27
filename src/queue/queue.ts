import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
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

export type PromptBookStyle = 'photoreal' | 'pseudoreal' | 'anime';
export type PromptBookMedium = 'image' | 'video';

export interface PromptBook {
  id: string;
  bot: string;
  channelId: string;
  style: PromptBookStyle;
  medium: PromptBookMedium;
  prompts: string[];
  renders: number;
  videos: number;
  videoStatus: 'running' | 'done' | 'failed' | null;
  videoIndex: number | null;
  videoUrl: string | null;
  videoModel: string | null;
  videoError: string | null;
  createdAt: number;
  expiresAt: number;
}

export type PromptBookAccess =
  | { status: 'ok'; book: PromptBook }
  | { status: 'not-found' | 'forbidden' | 'expired' };

export type PromptBookRenderClaim =
  | { status: 'ok'; book: PromptBook; prompt: string; remaining: number }
  | { status: 'not-found' | 'forbidden' | 'expired' | 'bad-index' | 'cap' | 'busy' };

export type PromptBookVideoClaim =
  | { status: 'ok'; book: PromptBook; prompt: string; remaining: number }
  | { status: 'not-found' | 'forbidden' | 'expired' | 'bad-index' | 'cap' | 'busy' };

export type PromptBookVideoResult = { url: string; model: string } | { error: string };

const EXPLORE_TTL_MS = 24 * 60 * 60 * 1000;
const PROMPT_BOOK_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_PROMPT_BOOK_RENDERS = 8;
export const MAX_PROMPT_BOOK_VIDEOS = 1;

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
  private promptBooksInFlight = new Set<string>();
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
    );
    CREATE TABLE IF NOT EXISTS prompt_books(
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      bot TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      style TEXT NOT NULL,
      prompts TEXT NOT NULL,
      renders INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );`);
    const extraColumns = [
      ['medium', "TEXT NOT NULL DEFAULT 'image'"],
      ['videos', 'INTEGER NOT NULL DEFAULT 0'],
      ['video_status', 'TEXT'],
      ['video_index', 'INTEGER'],
      ['video_url', 'TEXT'],
      ['video_model', 'TEXT'],
      ['video_error', 'TEXT'],
    ] as const;
    for (const [name, definition] of extraColumns) {
      const columns = this.db.prepare('PRAGMA table_info(prompt_books)').all() as { name: string }[];
      if (!columns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE prompt_books ADD COLUMN ${name} ${definition}`);
      }
    }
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

  createPromptBook(
    input: { bot: string; channelId: string; style: PromptBookStyle; medium?: PromptBookMedium; prompts: string[] },
    now = Date.now(),
  ): { book: PromptBook; token: string } {
    if (input.prompts.length === 0) throw new Error('prompt book needs at least one prompt');
    const id = randomBytes(10).toString('hex');
    const token = randomBytes(32).toString('base64url');
    const medium: PromptBookMedium = input.medium ?? 'image';
    const book: PromptBook = {
      id,
      bot: input.bot,
      channelId: input.channelId,
      style: input.style,
      medium,
      prompts: [...input.prompts],
      renders: 0,
      videos: 0,
      videoStatus: null,
      videoIndex: null,
      videoUrl: null,
      videoModel: null,
      videoError: null,
      createdAt: now,
      expiresAt: now + PROMPT_BOOK_TTL_MS,
    };
    this.db
      .prepare(
        `INSERT INTO prompt_books
          (id, token_hash, bot, channel_id, style, medium, prompts, renders, created_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        createHash('sha256').update(token).digest('hex'),
        input.bot,
        input.channelId,
        input.style,
        medium,
        JSON.stringify(input.prompts),
        0,
        now,
        book.expiresAt,
      );
    return { book, token };
  }

  getPromptBook(id: string, token: string, now = Date.now()): PromptBookAccess {
    const row = this.db
      .prepare(
        `SELECT id, token_hash, bot, channel_id, style, medium, prompts, renders, videos, video_status, video_index,
                video_url, video_model, video_error, created_at, expires_at
         FROM prompt_books WHERE id = ?`,
      )
      .get(id) as
      | {
          id: string;
          token_hash: string;
          bot: string;
          channel_id: string;
          style: PromptBookStyle;
          medium: PromptBookMedium | null;
          prompts: string;
          renders: number;
          videos: number;
          video_status: 'running' | 'done' | 'failed' | null;
          video_index: number | null;
          video_url: string | null;
          video_model: string | null;
          video_error: string | null;
          created_at: number;
          expires_at: number;
        }
      | undefined;
    if (!row) return { status: 'not-found' };
    const expected = Buffer.from(row.token_hash, 'hex');
    const provided = createHash('sha256').update(token).digest();
    if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
      return { status: 'forbidden' };
    }
    const book: PromptBook = {
      id: row.id,
      bot: row.bot,
      channelId: row.channel_id,
      style: row.style,
      medium: row.medium === 'video' ? 'video' : 'image',
      prompts: JSON.parse(row.prompts) as string[],
      renders: row.renders,
      videos: row.videos,
      videoStatus: row.video_status,
      videoIndex: row.video_index,
      videoUrl: row.video_url,
      videoModel: row.video_model,
      videoError: row.video_error,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
    if (book.expiresAt <= now) return { status: 'expired' };
    return { status: 'ok', book };
  }

  claimPromptBookRender(id: string, token: string, index: number, now = Date.now()): PromptBookRenderClaim {
    const access = this.getPromptBook(id, token, now);
    if (access.status !== 'ok') return access;
    if (!Number.isInteger(index) || index < 0 || index >= access.book.prompts.length) {
      return { status: 'bad-index' };
    }
    if (this.promptBooksInFlight.has(id)) return { status: 'busy' };
    if (access.book.renders >= MAX_PROMPT_BOOK_RENDERS) return { status: 'cap' };

    this.promptBooksInFlight.add(id);
    try {
      const updated = this.db
        .prepare('UPDATE prompt_books SET renders = renders + 1 WHERE id = ? AND renders < ? AND expires_at > ?')
        .run(id, MAX_PROMPT_BOOK_RENDERS, now);
      if (Number(updated.changes) !== 1) {
        this.promptBooksInFlight.delete(id);
        const refreshed = this.getPromptBook(id, token, now);
        return refreshed.status === 'ok' && refreshed.book.renders >= MAX_PROMPT_BOOK_RENDERS
          ? { status: 'cap' }
          : refreshed.status === 'ok'
            ? { status: 'busy' }
            : refreshed;
      }
      const book = { ...access.book, renders: access.book.renders + 1 };
      return {
        status: 'ok',
        book,
        prompt: book.prompts[index]!,
        remaining: MAX_PROMPT_BOOK_RENDERS - book.renders,
      };
    } catch (error) {
      this.promptBooksInFlight.delete(id);
      throw error;
    }
  }

  finishPromptBookRender(id: string, succeeded: boolean): void {
    if (!this.promptBooksInFlight.has(id)) return;
    if (!succeeded) {
      this.db
        .prepare('UPDATE prompt_books SET renders = MAX(0, renders - 1) WHERE id = ?')
        .run(id);
    }
    this.promptBooksInFlight.delete(id);
  }

  claimPromptBookVideo(id: string, token: string, index: number, now = Date.now()): PromptBookVideoClaim {
    const access = this.getPromptBook(id, token, now);
    if (access.status !== 'ok') return access;
    if (!Number.isInteger(index) || index < 0 || index >= access.book.prompts.length) {
      return { status: 'bad-index' };
    }
    if (access.book.videoStatus === 'running') return { status: 'busy' };
    if (access.book.videos >= MAX_PROMPT_BOOK_VIDEOS) return { status: 'cap' };

    const updated = this.db
      .prepare(
        `UPDATE prompt_books
         SET videos = videos + 1, video_status = 'running', video_index = ?,
             video_url = NULL, video_model = NULL, video_error = NULL
         WHERE id = ? AND videos < ? AND expires_at > ? AND (video_status IS NULL OR video_status <> 'running')`,
      )
      .run(index, id, MAX_PROMPT_BOOK_VIDEOS, now);
    if (Number(updated.changes) !== 1) {
      const refreshed = this.getPromptBook(id, token, now);
      if (refreshed.status !== 'ok') return refreshed;
      return refreshed.book.videoStatus === 'running'
        ? { status: 'busy' }
        : refreshed.book.videos >= MAX_PROMPT_BOOK_VIDEOS
          ? { status: 'cap' }
          : { status: 'busy' };
    }

    const book: PromptBook = {
      ...access.book,
      videos: access.book.videos + 1,
      videoStatus: 'running',
      videoIndex: index,
      videoUrl: null,
      videoModel: null,
      videoError: null,
    };
    return {
      status: 'ok',
      book,
      prompt: book.prompts[index]!,
      remaining: MAX_PROMPT_BOOK_VIDEOS - book.videos,
    };
  }

  finishPromptBookVideo(id: string, result: PromptBookVideoResult): void {
    if ('error' in result) {
      this.db
        .prepare(
          `UPDATE prompt_books
           SET videos = MAX(0, videos - 1), video_status = 'failed',
               video_url = NULL, video_model = NULL, video_error = ?
           WHERE id = ? AND video_status = 'running'`,
        )
        .run(result.error, id);
      return;
    }
    this.db
      .prepare(
        `UPDATE prompt_books
         SET video_status = 'done', video_url = ?, video_model = ?, video_error = NULL
         WHERE id = ? AND video_status = 'running'`,
      )
      .run(result.url, result.model, id);
  }

  /** Call once at startup. Returns interrupted runs (now failed) and deliveries to resume. */
  recover(): { interrupted: Job[]; resume: Job[] } {
    this.db
      .prepare(
        `UPDATE prompt_books
         SET videos = MAX(0, videos - 1), video_status = 'failed',
             video_url = NULL, video_model = NULL, video_error = 'interrupted by restart'
         WHERE video_status = 'running'`,
      )
      .run();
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

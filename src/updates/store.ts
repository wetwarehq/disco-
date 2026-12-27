import { DatabaseSync } from 'node:sqlite';
import type { FeedCursor, StoredItem } from './types.js';

type Row = Record<string, unknown>;

function toItem(row: Row): StoredItem {
  return {
    vid: row.vid as string,
    feedId: row.feed_id as string,
    guid: row.guid as string,
    title: row.title as string,
    url: row.url as string,
    summary: row.summary as string,
    publishedAt: Number(row.published_at),
    fetchedAt: Number(row.fetched_at),
    score: Number(row.score),
    shared: JSON.parse(row.shared_json as string) as string[],
    matched: Number(row.matched) === 1,
  };
}

export class UpdatesStore {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS feeds (
        feed_id TEXT PRIMARY KEY,
        etag TEXT,
        last_modified TEXT,
        next_poll_at INTEGER NOT NULL,
        failures INTEGER NOT NULL,
        last_error TEXT,
        last_ok_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS items (
        vid TEXT PRIMARY KEY,
        feed_id TEXT NOT NULL,
        guid TEXT NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        summary TEXT NOT NULL,
        published_at INTEGER NOT NULL,
        fetched_at INTEGER NOT NULL,
        score REAL NOT NULL,
        shared_json TEXT NOT NULL,
        matched INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_items_published ON items (published_at DESC);
      CREATE TABLE IF NOT EXISTS seen (vid TEXT PRIMARY KEY, seen_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  cursor(feedId: string): FeedCursor | null {
    const row = this.db.prepare('SELECT * FROM feeds WHERE feed_id = ?').get(feedId) as Row | undefined;
    if (!row) return null;
    return {
      feedId,
      etag: (row.etag as string | null) ?? null,
      lastModified: (row.last_modified as string | null) ?? null,
      nextPollAt: Number(row.next_poll_at),
      failures: Number(row.failures),
      lastError: (row.last_error as string | null) ?? null,
      lastOkAt: row.last_ok_at === null ? null : Number(row.last_ok_at),
    };
  }

  saveCursor(c: FeedCursor): void {
    this.db
      .prepare(
        `INSERT INTO feeds (feed_id, etag, last_modified, next_poll_at, failures, last_error, last_ok_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(feed_id) DO UPDATE SET etag = excluded.etag, last_modified = excluded.last_modified,
           next_poll_at = excluded.next_poll_at, failures = excluded.failures,
           last_error = excluded.last_error, last_ok_at = excluded.last_ok_at`,
      )
      .run(c.feedId, c.etag, c.lastModified, c.nextPollAt, c.failures, c.lastError, c.lastOkAt);
  }

  /** True once an item has been scored, whether or not it was kept. */
  seen(vid: string): boolean {
    return this.db.prepare('SELECT 1 FROM seen WHERE vid = ?').get(vid) !== undefined;
  }

  markSeen(vid: string, now: number): void {
    this.db.prepare('INSERT OR IGNORE INTO seen (vid, seen_at) VALUES (?, ?)').run(vid, now);
  }

  addItem(item: StoredItem): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO items
           (vid, feed_id, guid, title, url, summary, published_at, fetched_at, score, shared_json, matched)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.vid,
        item.feedId,
        item.guid,
        item.title,
        item.url,
        item.summary,
        item.publishedAt,
        item.fetchedAt,
        item.score,
        JSON.stringify(item.shared),
        item.matched ? 1 : 0,
      );
  }

  rescore(vid: string, score: number, shared: readonly string[], matched: boolean): void {
    this.db
      .prepare('UPDATE items SET score = ?, shared_json = ?, matched = ? WHERE vid = ?')
      .run(score, JSON.stringify(shared), matched ? 1 : 0, vid);
  }

  /** Every stored item of a feed, including ones its filter dropped. */
  all(feedId: string): StoredItem[] {
    return (this.db.prepare('SELECT * FROM items WHERE feed_id = ?').all(feedId) as Row[]).map(toItem);
  }

  latest(limit: number, feedIds: readonly string[]): StoredItem[] {
    if (feedIds.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM items WHERE matched = 1 AND feed_id IN (${feedIds.map(() => '?').join(',')})
         ORDER BY published_at DESC, fetched_at DESC, vid LIMIT ?`,
      )
      .all(...feedIds, limit) as Row[];
    return rows.map(toItem);
  }

  prune(before: number): number {
    return Number(this.db.prepare('DELETE FROM items WHERE fetched_at < ?').run(before).changes);
  }

  meta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as Row | undefined;
    return row ? (row.value as string) : null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  close(): void {
    this.db.close();
  }
}

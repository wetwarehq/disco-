import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export interface WalletLink {
  userId: string;
  topic: string;
  createdAt: number;
}

interface LinkRow {
  user_id: string;
  topic: string;
  created_at: number;
}

function toLink(row: LinkRow): WalletLink {
  return { userId: row.user_id, topic: row.topic, createdAt: row.created_at };
}

/**
 * Holds wallet links and the WalletConnect client's own state, which includes session keys.
 * The key-value methods match WalletConnect's `IKeyValueStorage`.
 */
export class WalletStore {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 5000 });
    // SQLite gives the -wal and -shm files the same mode as the main database file.
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS wallet_links (
        user_id TEXT PRIMARY KEY,
        topic TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS walletconnect_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  link(userId: string): WalletLink | null {
    const row = this.db.prepare('SELECT * FROM wallet_links WHERE user_id = ?').get(userId) as LinkRow | undefined;
    return row ? toLink(row) : null;
  }

  links(): WalletLink[] {
    return (this.db.prepare('SELECT * FROM wallet_links').all() as unknown as LinkRow[]).map(toLink);
  }

  saveLink(userId: string, topic: string, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO wallet_links (user_id, topic, created_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET topic = excluded.topic, created_at = excluded.created_at`,
      )
      .run(userId, topic, now);
  }

  removeLink(topic: string): void {
    this.db.prepare('DELETE FROM wallet_links WHERE topic = ?').run(topic);
  }

  async getKeys(): Promise<string[]> {
    return (await this.getEntries()).map(([key]) => key);
  }

  async getEntries<T = unknown>(): Promise<[string, T][]> {
    const rows = this.db.prepare('SELECT key, value FROM walletconnect_kv').all() as { key: string; value: string }[];
    return rows.map((row) => [row.key, JSON.parse(row.value) as T]);
  }

  async getItem<T = unknown>(key: string): Promise<T | undefined> {
    const row = this.db.prepare('SELECT value FROM walletconnect_kv WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  async setItem<T = unknown>(key: string, value: T): Promise<void> {
    if (value === undefined) return this.removeItem(key);
    this.db
      .prepare(
        `INSERT INTO walletconnect_kv (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, JSON.stringify(value));
  }

  async removeItem(key: string): Promise<void> {
    this.db.prepare('DELETE FROM walletconnect_kv WHERE key = ?').run(key);
  }

  close(): void {
    this.db.close();
  }
}

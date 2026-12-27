import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export interface WalletLink {
  userId: string;
  topic: string;
  createdAt: number;
}

export type PaymentStatus = 'pending' | 'cancelled' | 'paying' | 'paid' | 'uncertain' | 'failed';

export interface PaymentTerms {
  url: string;
  network: string;
  asset: string;
  payTo: string;
  /** USDC in millionths. */
  amount: number;
  maxTimeoutSeconds: number;
}

export interface PaymentRecord {
  id: string;
  terms: PaymentTerms;
  requestedBy: string;
  status: PaymentStatus;
  transaction: string | null;
  expiresAt: number;
}

interface PaymentRow {
  id: string;
  terms: string;
  requested_by: string;
  status: PaymentStatus;
  tx: string | null;
  expires_at: number;
}

function toPayment(row: PaymentRow): PaymentRecord {
  return {
    id: row.id,
    terms: JSON.parse(row.terms) as PaymentTerms,
    requestedBy: row.requested_by,
    status: row.status,
    transaction: row.tx,
    expiresAt: row.expires_at,
  };
}

/** A day, plus the 10 minutes a signed payment can take to settle after approval. */
const SPEND_WINDOW_MS = (24 * 60 + 10) * 60 * 1000;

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
      CREATE TABLE IF NOT EXISTS wallet_payments (
        id TEXT PRIMARY KEY,
        terms TEXT NOT NULL,
        amount INTEGER NOT NULL,
        requested_by TEXT NOT NULL,
        approved_by TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        tx TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        approved_at INTEGER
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

  createPayment(id: string, terms: PaymentTerms, requestedBy: string, ttlMs: number, now = Date.now()): PaymentRecord {
    this.db
      .prepare(
        `INSERT INTO wallet_payments (id, terms, amount, requested_by, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, JSON.stringify(terms), terms.amount, requestedBy, now, now + ttlMs);
    return this.payment(id)!;
  }

  payment(id: string): PaymentRecord | null {
    const row = this.db.prepare('SELECT * FROM wallet_payments WHERE id = ?').get(id) as PaymentRow | undefined;
    return row ? toPayment(row) : null;
  }

  /** Money that left, or may have left, Disco's wallet in the last 24 hours. */
  spentLastDay(now = Date.now()): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total FROM wallet_payments
         WHERE status IN ('paying', 'paid', 'uncertain') AND approved_at >= ?`,
      )
      .get(now - SPEND_WINDOW_MS) as { total: number };
    return row.total;
  }

  /** Moves a pending payment to `paying` once, and only if it fits under the daily cap. */
  claimPayment(id: string, userId: string, maxDaily: number, now = Date.now()): PaymentRecord | string {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.claim(id, userId, maxDaily, now);
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private claim(id: string, userId: string, maxDaily: number, now: number): PaymentRecord | string {
    const payment = this.payment(id);
    if (!payment) return 'This payment request no longer exists.';
    if (payment.status !== 'pending') return `This payment is already ${payment.status}.`;
    if (payment.expiresAt <= now) return 'This payment request expired. Ask for a new one.';
    if (this.spentLastDay(now) + payment.terms.amount > maxDaily) return 'This payment would pass the 24-hour cap.';
    this.db
      .prepare("UPDATE wallet_payments SET status = 'paying', approved_by = ?, approved_at = ? WHERE id = ?")
      .run(userId, now, id);
    return this.payment(id)!;
  }

  cancelPayment(id: string): boolean {
    return (
      this.db.prepare("UPDATE wallet_payments SET status = 'cancelled' WHERE id = ? AND status = 'pending'").run(id)
        .changes === 1
    );
  }

  finishPayment(id: string, status: 'paid' | 'uncertain' | 'failed', transaction: string | null): PaymentRecord {
    this.db.prepare('UPDATE wallet_payments SET status = ?, tx = ? WHERE id = ?').run(status, transaction, id);
    return this.payment(id)!;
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

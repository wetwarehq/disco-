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

export type InvestChain = 'base' | 'polygon' | 'ethereum' | 'bsc' | 'solana';

export interface InvestTerms {
  ticker: string;
  chain: InvestChain;
  token: string;
  decimals: number;
  /** USDC in millionths. */
  amount: number;
  /** Target token base units, as decimal strings. */
  expectedOut: string;
  minOut: string;
  maxHops: number;
  /** One line per market hop, e.g. `USDC → WETH (uniswapv3)`. */
  hops: string[];
  /**
   * Set when the run sells the target instead: `tokens` base units go, USDC is paid to `payout`.
   * Then `amount` is 0, because nothing is spent, and the amounts out are USDC in millionths.
   */
  sell?: { tokens: string; payout: string };
}

export interface InvestRecord {
  id: string;
  terms: InvestTerms;
  requestedBy: string;
  status: PaymentStatus;
  transaction: string | null;
  /** Target token base units that arrived, once confirmed. */
  received: string | null;
  expiresAt: number;
}

interface InvestRow extends Omit<PaymentRow, 'terms'> {
  terms: string;
  received: string | null;
}

function toInvest(row: InvestRow): InvestRecord {
  return {
    id: row.id,
    terms: JSON.parse(row.terms) as InvestTerms,
    requestedBy: row.requested_by,
    status: row.status,
    transaction: row.tx,
    received: row.received,
    expiresAt: row.expires_at,
  };
}

type SpendTable = 'wallet_payments' | 'autoinvest_runs';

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
      CREATE TABLE IF NOT EXISTS autoinvest_runs (
        id TEXT PRIMARY KEY,
        terms TEXT NOT NULL,
        amount INTEGER NOT NULL,
        requested_by TEXT NOT NULL,
        approved_by TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        tx TEXT,
        received TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        approved_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS autoinvest_auto (
        ticker TEXT PRIMARY KEY,
        last_run INTEGER NOT NULL DEFAULT 0,
        paused INTEGER NOT NULL DEFAULT 0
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

  /** Money that left, or may have left, Disco's wallet in the last 24 hours, across payments and autoinvest. */
  spentLastDay(now = Date.now()): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total FROM (
           SELECT amount, status, approved_at FROM wallet_payments
           UNION ALL
           SELECT amount, status, approved_at FROM autoinvest_runs
         ) WHERE status IN ('paying', 'paid', 'uncertain') AND approved_at >= ?`,
      )
      .get(now - SPEND_WINDOW_MS) as { total: number };
    return row.total;
  }

  /** Moves a pending payment to `paying` once, and only if it fits under the daily cap. */
  claimPayment(id: string, userId: string, maxDaily: number, now = Date.now()): PaymentRecord | string {
    const error = this.claim('wallet_payments', 'payment', id, userId, maxDaily, now);
    return error ?? this.payment(id)!;
  }

  private claim(
    table: SpendTable,
    noun: string,
    id: string,
    userId: string,
    maxDaily: number,
    now: number,
  ): string | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const error = this.claimInside(table, noun, id, userId, maxDaily, now);
      this.db.exec('COMMIT');
      return error;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private claimInside(
    table: SpendTable,
    noun: string,
    id: string,
    userId: string,
    maxDaily: number,
    now: number,
  ): string | null {
    const row = this.db.prepare(`SELECT status, expires_at, amount FROM ${table} WHERE id = ?`).get(id) as
      | { status: PaymentStatus; expires_at: number; amount: number }
      | undefined;
    if (!row) return `This ${noun} request no longer exists.`;
    if (row.status !== 'pending') return `This ${noun} is already ${row.status}.`;
    if (row.expires_at <= now) return `This ${noun} request expired. Ask for a new one.`;
    // A run that spends nothing (a sale) is never held back by the cap.
    if (row.amount > 0 && this.spentLastDay(now) + row.amount > maxDaily) return `This ${noun} would pass the 24-hour cap.`;
    this.db.prepare(`UPDATE ${table} SET status = 'paying', approved_by = ?, approved_at = ? WHERE id = ?`).run(userId, now, id);
    return null;
  }

  createInvest(id: string, terms: InvestTerms, requestedBy: string, ttlMs: number, now = Date.now()): InvestRecord {
    this.db
      .prepare(
        `INSERT INTO autoinvest_runs (id, terms, amount, requested_by, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, JSON.stringify(terms), terms.amount, requestedBy, now, now + ttlMs);
    return this.invest(id)!;
  }

  invest(id: string): InvestRecord | null {
    const row = this.db.prepare('SELECT * FROM autoinvest_runs WHERE id = ?').get(id) as InvestRow | undefined;
    return row ? toInvest(row) : null;
  }

  recentInvests(limit = 5): InvestRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM autoinvest_runs WHERE status != 'pending' ORDER BY created_at DESC LIMIT ?")
      .all(limit) as unknown as InvestRow[];
    return rows.map(toInvest);
  }

  /** Moves a pending autoinvest run to `paying` once, under the same daily cap as payments. */
  claimInvest(id: string, userId: string, maxDaily: number, now = Date.now()): InvestRecord | string {
    const error = this.claim('autoinvest_runs', 'autoinvest', id, userId, maxDaily, now);
    return error ?? this.invest(id)!;
  }

  /** Scheduled buying state for one ticker; `*` holds the pause for all of them. */
  autoState(ticker: string): { lastRun: number; paused: boolean } {
    const row = this.db.prepare('SELECT last_run, paused FROM autoinvest_auto WHERE ticker = ?').get(ticker) as
      | { last_run: number; paused: number }
      | undefined;
    return { lastRun: row?.last_run ?? 0, paused: row?.paused === 1 };
  }

  setAutoRun(ticker: string, now: number): void {
    this.db
      .prepare('INSERT INTO autoinvest_auto (ticker, last_run) VALUES (?, ?) ON CONFLICT(ticker) DO UPDATE SET last_run = excluded.last_run')
      .run(ticker, now);
  }

  setAutoPaused(ticker: string, paused: boolean): void {
    this.db
      .prepare('INSERT INTO autoinvest_auto (ticker, paused) VALUES (?, ?) ON CONFLICT(ticker) DO UPDATE SET paused = excluded.paused')
      .run(ticker, paused ? 1 : 0);
  }

  /** Keeps the swap's transaction ID as soon as it is known, so a restart cannot lose it. */
  noteInvestTransaction(id: string, transaction: string): void {
    this.db.prepare('UPDATE autoinvest_runs SET tx = ? WHERE id = ?').run(transaction, id);
  }

  /** Records that a run is about to sign; an empty transaction ID stands for "signing, not sent yet". */
  noteInvestSigning(id: string): void {
    this.db.prepare("UPDATE autoinvest_runs SET tx = '' WHERE id = ?").run(id);
  }

  /**
   * Settles runs cut off by a restart. One that had not reached signing moved no money and fails;
   * one that had is `uncertain`, and is returned.
   */
  interruptInvests(): InvestRecord[] {
    this.db.exec("UPDATE autoinvest_runs SET status = 'failed' WHERE status = 'paying' AND tx IS NULL");
    const rows = this.db.prepare("SELECT * FROM autoinvest_runs WHERE status = 'paying'").all() as unknown as InvestRow[];
    this.db.exec("UPDATE autoinvest_runs SET status = 'uncertain', tx = NULLIF(tx, '') WHERE status = 'paying'");
    return rows.map(toInvest);
  }

  cancelInvest(id: string): boolean {
    return (
      this.db.prepare("UPDATE autoinvest_runs SET status = 'cancelled' WHERE id = ? AND status = 'pending'").run(id)
        .changes === 1
    );
  }

  finishInvest(
    id: string,
    status: 'paid' | 'uncertain' | 'failed',
    transaction: string | null,
    received: string | null = null,
  ): InvestRecord {
    this.db
      .prepare('UPDATE autoinvest_runs SET status = ?, tx = ?, received = ? WHERE id = ?')
      .run(status, transaction, received, id);
    return this.invest(id)!;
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

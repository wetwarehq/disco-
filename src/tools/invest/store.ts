import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { addDecimal } from './decimal.js';
import { assertNotPaused, assertWithinSpendLimits, previewHash } from './policy.js';
import type {
  ApprovalRecord,
  ApprovalStatus,
  InvestMode,
  InvestPolicyConfig,
  OrderReceipt,
  QuotePreview,
  TradeSide,
  VenueName,
} from './types.js';

interface ApprovalRow {
  id: string;
  idempotency_key: string;
  mode: string;
  venue: string;
  side: string;
  asset: string;
  quote_asset: string;
  amount_input: string;
  resolved_amount: string;
  estimated_usd: string;
  preview_json: string;
  preview_hash: string;
  user_id: string;
  channel_id: string;
  status: string;
  external_id: string | null;
  receipt_json: string | null;
  error: string | null;
  created_at: number;
  approved_at: number | null;
  expires_at: number;
  updated_at: number;
}

function toRecord(row: ApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    mode: row.mode as InvestMode,
    venue: row.venue as VenueName,
    side: row.side as TradeSide,
    asset: row.asset,
    quoteAsset: row.quote_asset,
    amountInput: row.amount_input,
    resolvedAmount: row.resolved_amount,
    estimatedUsd: row.estimated_usd,
    preview: JSON.parse(row.preview_json) as QuotePreview,
    previewHash: row.preview_hash,
    userId: row.user_id,
    channelId: row.channel_id,
    status: row.status as ApprovalStatus,
    externalId: row.external_id,
    receipt: row.receipt_json ? (JSON.parse(row.receipt_json) as OrderReceipt) : null,
    error: row.error,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

export class InvestStore {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS invest_approvals (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        mode TEXT NOT NULL,
        venue TEXT NOT NULL,
        side TEXT NOT NULL,
        asset TEXT NOT NULL,
        quote_asset TEXT NOT NULL,
        amount_input TEXT NOT NULL,
        resolved_amount TEXT NOT NULL,
        estimated_usd TEXT NOT NULL,
        preview_json TEXT NOT NULL,
        preview_hash TEXT NOT NULL,
        user_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        external_id TEXT,
        receipt_json TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        approved_at INTEGER,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS invest_approvals_status_created ON invest_approvals(status, created_at);
      CREATE TABLE IF NOT EXISTS invest_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    try {
      this.db.exec('ALTER TABLE invest_approvals ADD COLUMN approved_at INTEGER');
    } catch {
      // Column already exists on fresh or migrated databases
    }
  }

  isPaused(): boolean {
    const row = this.db.prepare("SELECT value FROM invest_state WHERE key = 'paused'").get() as
      | { value: string }
      | undefined;
    return row?.value === '1';
  }

  setPaused(paused: boolean, userId: string, now = Date.now()): void {
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO invest_state (key, value, updated_at) VALUES ('paused', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(paused ? '1' : '0', now);
      this.db
        .prepare(
          `INSERT INTO invest_state (key, value, updated_at) VALUES ('paused_by', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(userId, now);
    });
  }

  rollingSpend24hUsd(now = Date.now()): string {
    const cutoff = now - DAY_MS;
    const rows = this.db
      .prepare(
        `SELECT estimated_usd FROM invest_approvals
         WHERE status IN ('executing', 'completed', 'uncertain') AND COALESCE(approved_at, created_at) >= ?`,
      )
      .all(cutoff) as { estimated_usd: string }[];
    let total = '0';
    for (const row of rows) {
      total = addDecimal(total, row.estimated_usd);
    }
    return total;
  }

  createApproval(params: {
    preview: QuotePreview;
    userId: string;
    channelId: string;
    ttlMs: number;
    now?: number;
  }): ApprovalRecord {
    const now = params.now ?? Date.now();
    const id = randomUUID().slice(0, 12);
    const idempotencyKey = randomUUID();
    const hash = previewHash(params.preview);
    const expiresAt = Math.min(params.preview.expiresAt ?? now + params.ttlMs, now + params.ttlMs);
    this.db
      .prepare(
        `INSERT INTO invest_approvals (
          id, idempotency_key, mode, venue, side, asset, quote_asset,
          amount_input, resolved_amount, estimated_usd, preview_json, preview_hash,
          user_id, channel_id, status, created_at, expires_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        id,
        idempotencyKey,
        params.preview.mode,
        params.preview.venue,
        params.preview.side,
        params.preview.asset,
        params.preview.quoteAsset,
        params.preview.amountInput,
        params.preview.resolvedAmount,
        params.preview.estimatedUsd,
        JSON.stringify(params.preview),
        hash,
        params.userId,
        params.channelId,
        now,
        expiresAt,
        now,
      );
    return this.getApproval(id)!;
  }

  getApproval(id: string): ApprovalRecord | null {
    const row = this.db.prepare('SELECT * FROM invest_approvals WHERE id = ?').get(id) as ApprovalRow | undefined;
    return row ? toRecord(row) : null;
  }

  listRecent(limit = 10): ApprovalRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM invest_approvals ORDER BY created_at DESC LIMIT ?')
      .all(limit) as unknown as ApprovalRow[];
    return rows.map(toRecord);
  }

  /**
   * Atomically validates ownership, expiry, pause state, and rolling 24h spend cap,
   * transitioning `pending -> executing` inside `BEGIN IMMEDIATE`.
   */
  claimApproval(
    id: string,
    userId: string,
    config: InvestPolicyConfig,
    now = Date.now(),
  ): { ok: true; record: ApprovalRecord } | { ok: false; reason: string } {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM invest_approvals WHERE id = ?').get(id) as ApprovalRow | undefined;
      if (!row) return { ok: false, reason: 'Approval request not found.' };
      if (row.user_id !== userId) {
        return { ok: false, reason: 'Only the user who requested this trade can approve it.' };
      }
      if (row.status !== 'pending') {
        return { ok: false, reason: `Approval is already ${row.status}.` };
      }
      if (row.expires_at <= now) {
        this.db
          .prepare("UPDATE invest_approvals SET status = 'expired', updated_at = ? WHERE id = ?")
          .run(now, id);
        return { ok: false, reason: 'Approval quote expired. Request a fresh quote.' };
      }
      try {
        assertNotPaused(this.isPaused());
        const spent24h = this.rollingSpend24hUsd(now);
        assertWithinSpendLimits(row.estimated_usd, spent24h, config);
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
      this.db
        .prepare("UPDATE invest_approvals SET status = 'executing', approved_at = ?, updated_at = ? WHERE id = ?")
        .run(now, now, id);
      const updated = this.db
        .prepare('SELECT * FROM invest_approvals WHERE id = ?')
        .get(id) as unknown as ApprovalRow;
      return { ok: true, record: toRecord(updated) };
    });
  }

  rejectApproval(
    id: string,
    userId: string,
    now = Date.now(),
  ): { ok: true; record: ApprovalRecord } | { ok: false; reason: string } {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM invest_approvals WHERE id = ?').get(id) as ApprovalRow | undefined;
      if (!row) return { ok: false, reason: 'Approval request not found.' };
      if (row.user_id !== userId) {
        return { ok: false, reason: 'Only the user who requested this trade can cancel it.' };
      }
      if (row.status !== 'pending') {
        return { ok: false, reason: `Approval is already ${row.status}.` };
      }
      this.db
        .prepare("UPDATE invest_approvals SET status = 'rejected', updated_at = ? WHERE id = ?")
        .run(now, id);
      const updated = this.db
        .prepare('SELECT * FROM invest_approvals WHERE id = ?')
        .get(id) as unknown as ApprovalRow;
      return { ok: true, record: toRecord(updated) };
    });
  }

  finishApproval(
    id: string,
    status: 'completed' | 'failed' | 'uncertain',
    receipt: OrderReceipt | null,
    error: string | null,
    now = Date.now(),
  ): ApprovalRecord {
    const externalId =
      receipt?.orderId && receipt.orderId !== receipt.idempotencyKey ? receipt.orderId : null;
    this.db
      .prepare(
        `UPDATE invest_approvals
         SET status = ?, external_id = COALESCE(?, external_id), receipt_json = COALESCE(?, receipt_json), error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        status,
        externalId,
        receipt ? JSON.stringify(receipt) : null,
        error,
        now,
        id,
      );
    return this.getApproval(id)!;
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

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLOutputValue, type StatementSync } from 'node:sqlite';
import type { HostResult } from './client.js';

export type HostStatus = 'pending' | 'running' | 'done' | 'denied' | 'expired';

export interface HostRecord {
  id: string;
  command: string;
  keys: string[];
  requestedBy: string;
  channelId?: string;
  messageId?: string;
  status: HostStatus;
  createdAt: number;
  expiresAt: number;
  approvedBy?: string;
  result?: HostResult;
}

export type StoredHostEntry = { record: HostRecord; finishedAt?: number };

const HOST_STATUSES = new Set<HostStatus>(['pending', 'running', 'done', 'denied', 'expired']);

function isHostStatus(value: string): value is HostStatus {
  return HOST_STATUSES.has(value as HostStatus);
}

function text(value: SQLOutputValue | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function integer(value: SQLOutputValue | undefined): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') {
    const asNumber = Number(value);
    if (Number.isSafeInteger(asNumber)) return asNumber;
  }
  return undefined;
}

function nullableText(value: SQLOutputValue | undefined): string | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : undefined;
}

function nullableInteger(value: SQLOutputValue | undefined): number | null | undefined {
  if (value === null || value === undefined) return null;
  return integer(value);
}

function parseKeys(raw: string): string[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.some((key) => typeof key !== 'string')) return undefined;
  return parsed as string[];
}

function isHostResult(value: unknown): value is HostResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  return (
    (typeof result.code === 'number' || result.code === null) &&
    (typeof result.signal === 'string' || result.signal === null) &&
    typeof result.timedOut === 'boolean' &&
    typeof result.truncated === 'boolean' &&
    typeof result.output === 'string' &&
    (result.error === undefined || typeof result.error === 'string')
  );
}

function parseResult(raw: string | null): HostResult | undefined {
  if (raw == null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isHostResult(parsed)) return undefined;
  return {
    code: parsed.code,
    signal: parsed.signal,
    timedOut: parsed.timedOut,
    truncated: parsed.truncated,
    output: parsed.output,
    ...(parsed.error !== undefined ? { error: parsed.error } : {}),
  };
}

function rowToEntry(row: Record<string, SQLOutputValue>): StoredHostEntry | undefined {
  const id = text(row.id);
  const command = text(row.command);
  const keysJson = text(row.keys_json);
  const requestedBy = text(row.requested_by);
  const statusRaw = text(row.status);
  const createdAt = integer(row.created_at);
  const expiresAt = integer(row.expires_at);
  if (
    !id ||
    command === undefined ||
    !keysJson ||
    requestedBy === undefined ||
    !statusRaw ||
    !isHostStatus(statusRaw) ||
    createdAt === undefined ||
    expiresAt === undefined
  ) {
    return undefined;
  }
  const keys = parseKeys(keysJson);
  if (!keys) return undefined;

  const channelId = nullableText(row.channel_id);
  const messageId = nullableText(row.message_id);
  const approvedBy = nullableText(row.approved_by);
  const resultJson = nullableText(row.result_json);
  const finishedAt = nullableInteger(row.finished_at);
  const result = parseResult(typeof resultJson === 'string' ? resultJson : null);
  const record: HostRecord = {
    id,
    command,
    keys,
    requestedBy,
    ...(typeof channelId === 'string' ? { channelId } : {}),
    ...(typeof messageId === 'string' ? { messageId } : {}),
    status: statusRaw,
    createdAt,
    expiresAt,
    ...(typeof approvedBy === 'string' ? { approvedBy } : {}),
    ...(result !== undefined ? { result } : {}),
  };
  return {
    record,
    ...(typeof finishedAt === 'number' ? { finishedAt } : {}),
  };
}

export class HostStore {
  private readonly db: DatabaseSync;
  private readonly upsertStmt: StatementSync;
  private readonly deleteStmt: StatementSync;
  private readonly selectAllStmt: StatementSync;
  private closed = false;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS host_requests (
        id TEXT PRIMARY KEY,
        command TEXT NOT NULL,
        keys_json TEXT NOT NULL,
        requested_by TEXT NOT NULL,
        channel_id TEXT,
        message_id TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        approved_by TEXT,
        result_json TEXT,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_host_requests_created_at
        ON host_requests(created_at);
    `);
    this.upsertStmt = this.db.prepare(`
      INSERT INTO host_requests (
        id, command, keys_json, requested_by, channel_id, message_id,
        status, created_at, expires_at, approved_by, result_json, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        command = excluded.command,
        keys_json = excluded.keys_json,
        requested_by = excluded.requested_by,
        channel_id = excluded.channel_id,
        message_id = excluded.message_id,
        status = excluded.status,
        created_at = excluded.created_at,
        expires_at = excluded.expires_at,
        approved_by = excluded.approved_by,
        result_json = excluded.result_json,
        finished_at = excluded.finished_at
    `);
    this.deleteStmt = this.db.prepare('DELETE FROM host_requests WHERE id = ?');
    this.selectAllStmt = this.db.prepare(`
      SELECT
        id, command, keys_json, requested_by, channel_id, message_id,
        status, created_at, expires_at, approved_by, result_json, finished_at
      FROM host_requests
      ORDER BY created_at ASC
    `);
  }

  loadAll(): StoredHostEntry[] {
    const entries: StoredHostEntry[] = [];
    for (const row of this.selectAllStmt.all()) {
      const entry = rowToEntry(row);
      if (entry) entries.push(entry);
    }
    return entries;
  }

  upsert(record: HostRecord, finishedAt?: number): void {
    this.upsertStmt.run(
      record.id,
      record.command,
      JSON.stringify(record.keys),
      record.requestedBy,
      record.channelId ?? null,
      record.messageId ?? null,
      record.status,
      record.createdAt,
      record.expiresAt,
      record.approvedBy ?? null,
      record.result !== undefined ? JSON.stringify(record.result) : null,
      finishedAt ?? null,
    );
  }

  delete(id: string): void {
    this.deleteStmt.run(id);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

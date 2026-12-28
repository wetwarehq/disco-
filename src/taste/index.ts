import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { OptionCount, OptionMedium } from './options.js';

export interface TasteConfig {
  /** Discord user IDs whose picks train the taste; everyone else can only pick their own result. */
  critics?: string[];
  /** Options per request (2 or 4) for each medium. */
  options?: Partial<Record<OptionMedium, OptionCount>>;
  /** Renders per server (or DM) per UTC day. */
  maxDailyRenders?: number;
}

export const DEFAULT_MAX_DAILY_RENDERS = 100;
/** `requesterId` of sets made through the HTTP hook. */
export const HOOK_REQUESTER = 'hook';
const RETENTION_MS = 180 * 24 * 60 * 60_000;

export interface StoredOption {
  position: number;
  label: string;
  prompt: string;
  bytes?: Buffer;
}

export interface OptionSet {
  id: string;
  medium: OptionMedium;
  request: string;
  requesterId: string;
  guildId: string | null;
  emojiName: string | null;
  options: StoredOption[];
}

export interface NewOptionSet {
  medium: OptionMedium;
  request: string;
  requesterId: string;
  guildId: string | null;
  /** False keeps the set in memory only (DMs, voice and private threads). */
  persist: boolean;
  model: string;
  style?: string;
  emojiName?: string;
  options: { label: string; prompt: string; bytes?: Buffer }[];
}

export type PickCheck =
  | { status: 'ok'; set: OptionSet; requester: boolean }
  | { status: 'missing' | 'forbidden' | 'picked' | 'bad-option' };

const SCHEMA = `
  PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS option_sets(
    id TEXT PRIMARY KEY, medium TEXT NOT NULL, request TEXT NOT NULL, style TEXT, model TEXT NOT NULL,
    emoji_name TEXT, requester_id TEXT NOT NULL, guild_id TEXT, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS options(
    set_id TEXT NOT NULL REFERENCES option_sets(id) ON DELETE CASCADE, position INTEGER NOT NULL,
    label TEXT NOT NULL, prompt TEXT NOT NULL, bytes BLOB, PRIMARY KEY(set_id, position)
  );
  CREATE TABLE IF NOT EXISTS picks(
    set_id TEXT NOT NULL REFERENCES option_sets(id) ON DELETE CASCADE, user_id TEXT NOT NULL,
    position INTEGER, trains INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(set_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS render_days(
    day TEXT NOT NULL, scope TEXT NOT NULL, renders INTEGER NOT NULL, PRIMARY KEY(day, scope)
  );
`;

export class TasteService {
  private readonly saved: DatabaseSync;
  private readonly temporary = new DatabaseSync(':memory:');
  private readonly critics: ReadonlySet<string>;

  constructor(
    private readonly opts: { dbPath: string; config?: TasteConfig; now?: () => number },
  ) {
    this.saved = new DatabaseSync(opts.dbPath);
    this.saved.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
    for (const db of [this.saved, this.temporary]) db.exec(SCHEMA);
    this.critics = new Set(opts.config?.critics ?? []);
  }

  count(medium: OptionMedium): OptionCount {
    return this.opts.config?.options?.[medium] ?? 4;
  }

  /** Books `renders` against today's limit for `scope`; false when they do not fit. */
  reserve(scope: string, renders: number): boolean {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const limit = this.opts.config?.maxDailyRenders ?? DEFAULT_MAX_DAILY_RENDERS;
    this.saved.prepare('DELETE FROM render_days WHERE day < ?').run(day);
    const { changes } = this.saved
      .prepare(
        `INSERT INTO render_days(day, scope, renders) SELECT ?, ?, ? WHERE ? <= ?
         ON CONFLICT(day, scope) DO UPDATE SET renders = renders + excluded.renders
         WHERE renders + excluded.renders <= ?`,
      )
      .run(day, scope, renders, renders, limit, limit);
    return Number(changes) > 0;
  }

  open(input: NewOptionSet): OptionSet {
    const db = input.persist ? this.saved : this.temporary;
    const id = randomBytes(8).toString('hex');
    const now = this.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM option_sets WHERE created_at < ?').run(now - RETENTION_MS);
      db.prepare(
        `INSERT INTO option_sets(id, medium, request, style, model, emoji_name, requester_id, guild_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.medium,
        input.request,
        input.style ?? null,
        input.model,
        input.emojiName ?? null,
        input.requesterId,
        input.guildId,
        now,
      );
      const insert = db.prepare('INSERT INTO options(set_id, position, label, prompt, bytes) VALUES (?, ?, ?, ?, ?)');
      input.options.forEach((option, index) =>
        insert.run(id, index + 1, option.label, option.prompt, option.bytes ?? null),
      );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return this.get(id)!;
  }

  /** Records the server a hook-made set was posted to. */
  setGuild(id: string, guildId: string | null): void {
    this.dbOf(id)?.prepare('UPDATE option_sets SET guild_id = ? WHERE id = ?').run(guildId, id);
  }

  get(id: string): OptionSet | null {
    const db = this.dbOf(id);
    if (!db) return null;
    const row = db.prepare('SELECT * FROM option_sets WHERE id = ?').get(id) as Record<string, unknown>;
    const options = db.prepare('SELECT * FROM options WHERE set_id = ? ORDER BY position').all(id) as Record<
      string,
      unknown
    >[];
    return {
      id,
      medium: row.medium as OptionMedium,
      request: String(row.request),
      requesterId: String(row.requester_id),
      guildId: row.guild_id === null ? null : String(row.guild_id),
      emojiName: row.emoji_name === null ? null : String(row.emoji_name),
      options: options.map((option) => ({
        position: Number(option.position),
        label: String(option.label),
        prompt: String(option.prompt),
        ...(option.bytes ? { bytes: Buffer.from(option.bytes as Uint8Array) } : {}),
      })),
    };
  }

  check(id: string, userId: string, position: number | null): PickCheck {
    const set = this.get(id);
    if (!set) return { status: 'missing' };
    const requester = set.requesterId === userId;
    if (!requester && !this.critics.has(userId)) return { status: 'forbidden' };
    if (this.pickers(id).has(userId)) return { status: 'picked' };
    if (position !== null && !set.options.some((option) => option.position === position)) {
      return { status: 'bad-option' };
    }
    return { status: 'ok', set, requester };
  }

  /** Saves a pick (`null` means none of them). One pick per person per set. */
  pick(id: string, userId: string, position: number | null): PickCheck {
    const checked = this.check(id, userId, position);
    if (checked.status !== 'ok') return checked;
    const db = this.dbOf(id)!;
    const trains = checked.set.guildId !== null && this.critics.has(userId);
    db.prepare('INSERT INTO picks(set_id, user_id, position, trains, created_at) VALUES (?, ?, ?, ?, ?)').run(
      id,
      userId,
      position,
      trains ? 1 : 0,
      this.now(),
    );
    if (checked.requester) db.prepare('UPDATE options SET bytes = NULL WHERE set_id = ?').run(id);
    return checked;
  }

  /** True once the requester and every critic have picked, so the buttons can go. */
  settled(id: string): boolean {
    const set = this.get(id);
    if (!set) return true;
    const picked = this.pickers(id);
    return [set.requesterId, ...this.critics].every((user) => user === HOOK_REQUESTER || picked.has(user));
  }

  close(): void {
    this.saved.close();
    this.temporary.close();
  }

  private pickers(id: string): Set<string> {
    const rows = this.dbOf(id)?.prepare('SELECT user_id FROM picks WHERE set_id = ?').all(id) ?? [];
    return new Set(rows.map((row) => String((row as { user_id: unknown }).user_id)));
  }

  private dbOf(id: string): DatabaseSync | null {
    return [this.saved, this.temporary].find((db) => db.prepare('SELECT 1 FROM option_sets WHERE id = ?').get(id)) ?? null;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }
}

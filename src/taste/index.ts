import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isContradiction, toAttributes, toMask, type Mask } from './lattice.js';
import type { TasteLoss, TasteRead } from './loss.js';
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

/** Where a set is shown. `persist: false` keeps it in memory only (DMs, voice and private threads). */
export interface OptionScope {
  guildId: string | null;
  persist: boolean;
}

export interface NewOptionSet extends OptionScope {
  medium: OptionMedium;
  request: string;
  requesterId: string;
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
  CREATE TABLE IF NOT EXISTS labels(
    set_id TEXT NOT NULL REFERENCES option_sets(id) ON DELETE CASCADE, position INTEGER NOT NULL,
    attributes TEXT NOT NULL, PRIMARY KEY(set_id, position)
  );
  CREATE TABLE IF NOT EXISTS decisions(
    set_id TEXT PRIMARY KEY REFERENCES option_sets(id) ON DELETE CASCADE, loss REAL NOT NULL, query REAL NOT NULL,
    miss REAL NOT NULL, merge REAL NOT NULL, judged INTEGER NOT NULL, options INTEGER NOT NULL, probe INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS render_days(
    day TEXT NOT NULL, scope TEXT NOT NULL, renders INTEGER NOT NULL, PRIMARY KEY(day, scope)
  );
`;

export class TasteService {
  /** Called after a set is written to disk; memory-only sets never reach it. */
  onStored: ((id: string) => void) | null = null;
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
    if (input.persist) this.onStored?.(id);
    return this.get(id)!;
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

  /** Newest stored sets with unfinished scoring, oldest first. */
  pendingDecisions(limit: number): string[] {
    const rows = this.saved
      .prepare(
        `SELECT s.id, l.attributes FROM option_sets s
         LEFT JOIN labels l ON l.set_id = s.id AND l.position = 0
         WHERE NOT EXISTS (SELECT 1 FROM decisions d WHERE d.set_id = s.id)
         ORDER BY s.created_at DESC, s.rowid DESC`,
      )
      .iterate();
    const pending: string[] = [];
    for (const row of rows) {
      if (pending.length >= limit) break;
      if (typeof row.attributes === 'string' && isContradiction(toMask(JSON.parse(row.attributes) as string[]))) continue;
      pending.push(String(row.id));
    }
    return pending.reverse();
  }

  requestLabel(id: string): Mask | null {
    const row = this.saved.prepare('SELECT attributes FROM labels WHERE set_id = ? AND position = 0').get(id);
    return typeof row?.attributes === 'string' ? toMask(JSON.parse(row.attributes) as string[]) : null;
  }

  /** Position 0 holds the request, the rest match the option positions. */
  saveLabels(id: string, request: Mask, options: readonly Mask[]): void {
    const insert = this.saved.prepare('INSERT OR REPLACE INTO labels(set_id, position, attributes) VALUES (?, ?, ?)');
    this.saved.exec('BEGIN IMMEDIATE');
    try {
      [request, ...options].forEach((mask, position) => insert.run(id, position, JSON.stringify(toAttributes(mask))));
      this.saved.exec('COMMIT');
    } catch (error) {
      this.saved.exec('ROLLBACK');
      throw error;
    }
  }

  /** Labelled reads for the same server and medium, as they stood when set `id` was made. */
  history(id: string): { at: number; reads: TasteRead[] } {
    const set = this.saved.prepare('SELECT rowid, * FROM option_sets WHERE id = ?').get(id) as Record<string, unknown>;
    const at = Number(set.created_at);
    const rows = this.saved
      .prepare(
        `SELECT s.id, s.created_at, l.position, l.attributes FROM option_sets s JOIN labels l ON l.set_id = s.id
         WHERE s.medium = ? AND s.guild_id IS ? AND s.rowid < ? ORDER BY s.rowid, l.position`,
      )
      .all(set.medium as string, set.guild_id as string | null, set.rowid as number) as Record<string, unknown>[];
    const picks = new Map<string, (number | null)[]>();
    for (const row of this.saved.prepare('SELECT set_id, position FROM picks WHERE trains = 1 AND created_at <= ?').all(at)) {
      const setId = String(row.set_id);
      picks.set(setId, [...(picks.get(setId) ?? []), row.position === null ? null : Number(row.position) - 1]);
    }
    const reads = new Map<string, TasteRead>();
    for (const row of rows) {
      const setId = String(row.id);
      const mask = toMask(JSON.parse(String(row.attributes)) as string[]);
      const read = reads.get(setId);
      if (read) read.options.push(mask);
      else {
        reads.set(setId, {
          at: Number(row.created_at),
          node: mask,
          options: [],
          picks: picks.get(setId) ?? [],
        });
      }
    }
    return { at, reads: [...reads.values()].filter((read) => !isContradiction(read.node)) };
  }

  saveDecision(id: string, decision: TasteLoss & { options: OptionCount; probe: boolean }): void {
    this.saved
      .prepare(
        `INSERT OR REPLACE INTO decisions(set_id, loss, query, miss, merge, judged, options, probe)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        decision.loss,
        decision.query,
        decision.miss,
        decision.merge,
        decision.judged,
        decision.options,
        decision.probe ? 1 : 0,
      );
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

import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { RecurseSource, RecurseService, RecurseThread } from './recurse.js';
import type { ImproveService, ImproveSnapshot, ImproveThread } from './improve.js';
import type { AbstractionConfig } from '../lattice/abstraction.js';
import { evaluateGate, type Completeness } from '../lattice/core.js';
import type { Envelope } from '../envelope.js';
import type { CegarResult } from '../rsi/cegar.js';

type Row = Record<string, unknown>;
type Outcome = 'merged' | 'reverted' | 'closed' | 'ci_failed';

export interface BackgroundRsiConfig {
  enabled?: boolean;
  repos?: string[];
  intervalMinutes?: number;
  autoApply?: boolean;
  allowIncomplete?: boolean;
  lossThreshold?: number;
  maxRefinementRounds?: number;
  velocityWindowTicks?: number;
  stallTicks?: number;
  cooldownMinutes?: number;
  maxPrsPerDay?: number;
  recurse?: { enabled?: boolean; source?: RecurseSource };
}

export interface BackgroundRsiDeps {
  improve: Pick<ImproveService, 'snapshot' | 'run' | 'preflight' | 'resolveRepo'>;
  recurse?: Pick<RecurseService, 'start' | 'preflight'> | null;
  openImproveThread?: (
    channelId: string,
    name: string,
    header: string,
    spec: string,
    mlir: string,
  ) => Promise<ImproveThread>;
  openRecurseThread?: (
    channelId: string,
    name: string,
    header: string,
    spec: string,
  ) => Promise<RecurseThread>;
  channelId?: string;
  botName: string;
  dbPath: string;
  config: BackgroundRsiConfig;
  now?: () => number;
  checkPrOutcome?: (prUrl: string) => Promise<Outcome | null>;
  log?: (message: string, extra: Record<string, unknown>) => void;
}

interface StoredSnapshot {
  repo: string;
  cegarStatus: CegarResult['status'] | null;
  at: number;
  sourceRoot: string;
  dahRoot: string;
  loss: number;
  real: number;
  spurious: number;
  cycles: number;
  files: number;
  lines: number;
}

interface StoredAction {
  repo: string;
  at: number;
  kind: 'apply' | 'recurse';
  sourceRoot: string;
  status: string;
  detail: string;
}

interface StoredAbstraction {
  generation: number;
  symbolScopedFiles: string[];
}

type VelocityPhase = 'warming' | 'growing' | 'stalling';

export type ImproveStatusPhase = 'disabled' | VelocityPhase;
export type ImproveStatusMode = 'disabled' | 'introspect' | 'apply';

export interface ImproveApiSnapshot {
  repo: string;
  at: number;
  cegarStatus: CegarResult['status'] | null;
  sourceRoot: string;
  dahRoot: string;
  loss: number;
  real: number;
  spurious: number;
  cycles: number;
  files: number;
  lines: number;
}

export interface ImproveApiAction {
  repo: string;
  at: number;
  kind: 'apply' | 'recurse';
  sourceRoot: string;
  status: string;
}

export interface ImproveApiStatus {
  phase: ImproveStatusPhase;
  epoch: number;
  mode: ImproveStatusMode;
  heartbeatAt: number | null;
  lastSnapshot: ImproveApiSnapshot | null;
  lastAction: ImproveApiAction | null;
}

function snapshotFromRow(row: Row): StoredSnapshot {
  return {
    repo: String(row.repo),
    cegarStatus: typeof row.cegar_status === 'string' ? row.cegar_status as CegarResult['status'] : null,
    at: Number(row.at),
    sourceRoot: String(row.source_root),
    dahRoot: String(row.dah_root),
    loss: Number(row.loss),
    real: Number(row.real),
    spurious: Number(row.spurious),
    cycles: Number(row.cycles),
    files: Number(row.files),
    lines: Number(row.lines),
  };
}

function actionFromRow(row: Row): StoredAction {
  return {
    repo: String(row.repo),
    at: Number(row.at),
    kind: row.kind as StoredAction['kind'],
    sourceRoot: String(row.source_root),
    status: String(row.status),
    detail: String(row.detail),
  };
}

function abstractionFromRow(row: Row | undefined): StoredAbstraction {
  if (!row) return { generation: 0, symbolScopedFiles: [] };
  try {
    const parsed = JSON.parse(String(row.files_json)) as unknown;
    return {
      generation: Number(row.generation),
      symbolScopedFiles: Array.isArray(parsed)
        ? [...new Set(parsed.filter((file): file is string => typeof file === 'string'))].sort()
        : [],
    };
  } catch {
    return { generation: Number(row.generation) || 0, symbolScopedFiles: [] };
  }
}

function errorDetail(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

export class BackgroundRsiService {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly enabled: boolean;
  private readonly autoApply: boolean;
  private readonly allowIncomplete: boolean;
  private readonly repos: string[];
  private readonly intervalMinutes: number;
  private readonly lossThreshold: number;
  private readonly maxRefinementRounds: number;
  private readonly velocityWindowTicks: number;
  private readonly stallTicks: number;
  private readonly cooldownMinutes: number;
  private readonly maxPrsPerDay: number;
  private readonly recurseEnabled: boolean;
  private readonly recurseSource: RecurseSource;
  private inFlight: Promise<void> | null = null;
  private firstTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private readonly decisions = new Map<string, string>();
  private lastHeartbeatAt: number | null = null;

  constructor(private readonly deps: BackgroundRsiDeps) {
    this.db = new DatabaseSync(deps.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS snapshots (
        id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        at INTEGER NOT NULL,
        cegar_status TEXT,
        source_root TEXT NOT NULL,
        dah_root TEXT NOT NULL,
        loss REAL NOT NULL,
        real INTEGER NOT NULL,
        spurious INTEGER NOT NULL,
        cycles INTEGER NOT NULL,
        files INTEGER NOT NULL,
        lines INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rsi_snapshots_repo_at ON snapshots (repo, at DESC);
      CREATE TABLE IF NOT EXISTS abstractions (
        repo TEXT PRIMARY KEY,
        generation INTEGER NOT NULL,
        files_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS actions (
        id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('apply', 'recurse')),
        source_root TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT NOT NULL,
        UNIQUE (repo, kind, source_root)
      );
      CREATE INDEX IF NOT EXISTS idx_rsi_actions_repo_at ON actions (repo, at DESC);
      CREATE TABLE IF NOT EXISTS outcomes (
        id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        pr_url TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('merged', 'reverted', 'closed', 'ci_failed')),
        goal TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rsi_outcomes_repo_at ON outcomes (repo, at DESC);
      CREATE INDEX IF NOT EXISTS idx_rsi_outcomes_repo_pr ON outcomes (repo, pr_url, at DESC);
      CREATE TABLE IF NOT EXISTS tracked_prs (
        repo TEXT NOT NULL,
        pr_url TEXT NOT NULL,
        goal TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (repo, pr_url)
      );
    `);
    const snapshotColumns = this.db.prepare('PRAGMA table_info(snapshots)').all() as Row[];
    if (!snapshotColumns.some((column) => column.name === 'cegar_status')) {
      this.db.exec('ALTER TABLE snapshots ADD COLUMN cegar_status TEXT');
    }
    this.now = deps.now ?? Date.now;
    this.enabled = deps.config.enabled ?? true;
    this.autoApply = deps.config.autoApply ?? true;
    this.allowIncomplete = deps.config.allowIncomplete ?? true;
    this.repos = [...new Set(deps.config.repos ?? [deps.improve.resolveRepo()])];
    this.intervalMinutes = deps.config.intervalMinutes ?? 60;
    this.lossThreshold = deps.config.lossThreshold ?? 0.25;
    this.maxRefinementRounds = deps.config.maxRefinementRounds ?? 4;
    this.velocityWindowTicks = deps.config.velocityWindowTicks ?? 6;
    this.stallTicks = deps.config.stallTicks ?? 3;
    this.cooldownMinutes = deps.config.cooldownMinutes ?? 360;
    this.maxPrsPerDay = deps.config.maxPrsPerDay ?? 1;
    this.recurseEnabled = deps.config.recurse?.enabled ?? true;
    this.recurseSource = deps.config.recurse?.source ?? 'agora';
  }

  start(): void {
    if (!this.enabled || this.firstTimer || this.intervalTimer) return;
    this.firstTimer = setTimeout(() => {
      this.firstTimer = null;
      void this.tick();
      this.intervalTimer = setInterval(
        () => void this.tick(),
        Math.min(this.intervalMinutes * 60_000, 2_147_483_647),
      );
      this.intervalTimer.unref();
    }, 60_000);
    this.firstTimer.unref();
  }

  tick(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const running = this.runTick();
    this.inFlight = running;
    void running.finally(() => {
      if (this.inFlight === running) this.inFlight = null;
    });
    return running;
  }

  private async runTick(): Promise<void> {
    this.lastHeartbeatAt = this.now();
    try {
      for (const repo of this.repos) {
        try {
          await this.tickRepo(repo);
        } catch (error) {
          this.decisions.set(repo, 'error');
          this.deps.log?.('background RSI repo tick failed', {
            repo,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      this.lastHeartbeatAt = this.now();
    }
  }

  private storedAbstraction(repo: string): StoredAbstraction {
    const row = this.db.prepare('SELECT generation, files_json FROM abstractions WHERE repo = ?').get(repo) as Row | undefined;
    return abstractionFromRow(row);
  }

  private saveAbstraction(repo: string, abstraction: AbstractionConfig): void {
    this.db.prepare(`
      INSERT INTO abstractions (repo, generation, files_json) VALUES (?, ?, ?)
      ON CONFLICT(repo) DO UPDATE SET generation = excluded.generation, files_json = excluded.files_json
    `).run(repo, abstraction.generation, JSON.stringify([...new Set(abstraction.symbolScopedFiles)].sort()));
  }

  private saveSnapshot(repo: string, at: number, snapshot: ImproveSnapshot): void {
    this.db.prepare(`
      INSERT INTO snapshots
        (id, repo, at, cegar_status, source_root, dah_root, loss, real, spurious, cycles, files, lines)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      randomUUID(),
      repo,
      at,
      snapshot.cegarStatus,
      snapshot.sourceRoot,
      snapshot.dahRoot,
      snapshot.loss.loss,
      snapshot.real,
      snapshot.spurious,
      snapshot.cycles,
      snapshot.stats.files,
      snapshot.stats.totalLines,
    );
  }

  recordOutcome(input: {
    repo: string;
    prUrl: string;
    status: Outcome;
    goal: string;
  }): void {
    const at = this.now();
    this.db.prepare(`
      INSERT INTO outcomes (id, repo, pr_url, status, goal, at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), input.repo, input.prUrl, input.status, input.goal, at);
  }

  recentOutcomeScore(repo: string, limit = 10): {
    total: number;
    merged: number;
    reverted: number;
    ciFailed: number;
    score: number;
  } {
    const rows = this.db.prepare(`
      SELECT status FROM (
        SELECT status, at, rowid, ROW_NUMBER() OVER (PARTITION BY pr_url ORDER BY at DESC, rowid DESC) AS rank
        FROM outcomes WHERE repo = ?
      ) WHERE rank = 1 ORDER BY at DESC, rowid DESC LIMIT ?
    `).all(repo, limit) as Row[];
    let merged = 0;
    let reverted = 0;
    let ciFailed = 0;
    for (const row of rows) {
      if (row.status === 'merged') merged += 1;
      else if (row.status === 'reverted') reverted += 1;
      else if (row.status === 'ci_failed') ciFailed += 1;
    }
    return {
      total: rows.length,
      merged,
      reverted,
      ciFailed,
      score: merged - 2 * reverted - ciFailed,
    };
  }

  private trackPr(repo: string, prUrl: string, goal: string): void {
    this.db.prepare('INSERT OR IGNORE INTO tracked_prs (repo, pr_url, goal, at) VALUES (?, ?, ?, ?)')
      .run(repo, prUrl, goal, this.now());
  }

  private async refreshOutcomes(repo: string): Promise<void> {
    const check = this.deps.checkPrOutcome;
    if (!check) return;
    const tracked = this.db.prepare(`
      SELECT pr_url, goal, status FROM (
        SELECT pr.pr_url, pr.goal, pr.at, pr.rowid, (
          SELECT status FROM outcomes
          WHERE repo = pr.repo AND pr_url = pr.pr_url
          ORDER BY at DESC, rowid DESC LIMIT 1
        ) AS status
        FROM tracked_prs AS pr WHERE pr.repo = ?
      )
      WHERE status IS NULL OR status NOT IN ('reverted', 'closed')
      ORDER BY at DESC, rowid DESC LIMIT 10
    `).all(repo) as Row[];
    for (const row of tracked) {
      const prUrl = String(row.pr_url);
      try {
        const status = await check(prUrl);
        if (status === null && row.status === 'ci_failed') {
          this.db.prepare("DELETE FROM outcomes WHERE repo = ? AND pr_url = ? AND status = 'ci_failed'").run(repo, prUrl);
        } else if (status !== null && status !== row.status) {
          this.recordOutcome({ repo, prUrl, status, goal: String(row.goal) });
        }
      } catch (error) {
        this.deps.log?.('background RSI outcome check failed', {
          repo, prUrl, errorType: error instanceof Error ? error.name : typeof error,
        });
      }
    }
  }

  private recentSnapshots(repo: string): StoredSnapshot[] {
    const rows = this.db.prepare(`
      SELECT * FROM (
        SELECT * FROM snapshots WHERE repo = ? ORDER BY at DESC, id DESC LIMIT ?
      ) ORDER BY at ASC, id ASC
    `).all(repo, this.velocityWindowTicks) as Row[];
    return rows.map(snapshotFromRow);
  }

  private velocity(snapshots: StoredSnapshot[]): { phase: VelocityPhase; rootChanges: number } {
    let rootChanges = 0;
    for (let index = 1; index < snapshots.length; index += 1) {
      if (snapshots[index]!.sourceRoot !== snapshots[index - 1]!.sourceRoot) rootChanges += 1;
    }
    if (snapshots.length < this.stallTicks) return { phase: 'warming', rootChanges };
    const recent = snapshots.slice(-this.stallTicks);
    if (recent.every((snapshot) => snapshot.sourceRoot === recent[0]!.sourceRoot)) {
      return { phase: 'stalling', rootChanges };
    }
    return { phase: 'growing', rootChanges };
  }

  private latestAction(repo: string): StoredAction | null {
    const row = this.db.prepare('SELECT * FROM actions WHERE repo = ? ORDER BY at DESC, id DESC LIMIT 1').get(repo) as Row | undefined;
    return row ? actionFromRow(row) : null;
  }

  private actionsToday(repo: string, now: number): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM actions WHERE repo = ? AND at >= ?').get(repo, now - 24 * 60 * 60_000) as Row;
    return Number(row.count);
  }

  private dedupHit(repo: string, kind: StoredAction['kind'], sourceRoot: string): boolean {
    return this.db.prepare('SELECT 1 FROM actions WHERE repo = ? AND kind = ? AND source_root = ?').get(repo, kind, sourceRoot) !== undefined;
  }

  private saveAction(
    repo: string,
    at: number,
    kind: StoredAction['kind'],
    sourceRoot: string,
    status: string,
    detail: string,
  ): void {
    this.db.prepare(`
      INSERT OR IGNORE INTO actions (id, repo, at, kind, source_root, status, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), repo, at, kind, sourceRoot, status, detail);
  }

  private async tickRepo(repo: string): Promise<void> {
    const stored = this.storedAbstraction(repo);
    const snapshot = await this.deps.improve.snapshot(repo, stored, this.maxRefinementRounds);
    const at = this.now();
    this.saveSnapshot(repo, at, snapshot);
    this.saveAbstraction(repo, snapshot.abstraction);
    await this.refreshOutcomes(repo);

    const velocity = this.velocity(this.recentSnapshots(repo));
    if (snapshot.cegarStatus === 'unsound' || snapshot.cegarStatus === 'inadmissible') {
      this.decisions.set(repo, 'blocked');
      this.deps.log?.('background RSI CEGAR stopped without a sound admissible result', {
        repo,
        cegarStatus: snapshot.cegarStatus,
      });
      return;
    }

    if (snapshot.cegarStatus === 'max-rounds' ||
      (snapshot.loss.loss > this.lossThreshold && snapshot.cegarStatus !== 'converged')) {
      this.decisions.set(repo, 'refining');
      this.deps.log?.('background RSI CEGAR requires more refinement', {
        repo,
        cegarStatus: snapshot.cegarStatus,
        loss: snapshot.loss.loss,
        threshold: this.lossThreshold,
      });
      return;
    }
    if (snapshot.cegarStatus === 'converged' && snapshot.loss.loss > this.lossThreshold) {
      this.deps.log?.('background RSI converged with irreducible abstraction loss', {
        repo,
        cegarStatus: snapshot.cegarStatus,
        loss: snapshot.loss.loss,
        threshold: this.lossThreshold,
      });
    }

    const completeness: Completeness = !snapshot.stats.truncated && snapshot.fixpointConverged ? 'complete' : 'truncated';
    const gate = evaluateGate(
      { value: snapshot, support: snapshot.stats.files, completeness, provenance: [snapshot.sourceRoot] },
      {
        mode: this.autoApply ? 'live' : 'off',
        minSupport: 1,
        maxLoss: Infinity,
        requireComplete: !this.allowIncomplete,
      },
      { loss: snapshot.loss.loss },
    );
    if (!gate.allowed && gate.reason !== 'off') {
      this.decisions.set(repo, 'blocked');
      this.deps.log?.('background RSI lattice gate blocked action', { repo, ...gate });
      return;
    }
    if (gate.allowed && completeness === 'truncated') {
      this.deps.log?.('background RSI acting on incomplete analysis', {
        repo,
        support: snapshot.stats.files,
        loss: snapshot.loss.loss,
      });
    }
    const outcomes = this.recentOutcomeScore(repo);
    if (gate.allowed && outcomes.score < -1) {
      this.decisions.set(repo, 'blocked');
      this.deps.log?.('background RSI outcome score blocked action', { repo, ...outcomes });
      return;
    }

    const preflight = this.deps.improve.preflight(repo, 'apply');
    if (preflight) {
      this.decisions.set(repo, preflight.status);
      return;
    }

    const actionKind: StoredAction['kind'] = velocity.phase === 'stalling' ? 'recurse' : 'apply';
    const lastAction = this.latestAction(repo);
    const cooling = lastAction !== null && at - lastAction.at < this.cooldownMinutes * 60_000;
    const dailyLimit = this.actionsToday(repo, at) >= this.maxPrsPerDay;
    const dedup = this.dedupHit(repo, actionKind, snapshot.sourceRoot);
    if (
      !gate.allowed ||
      !this.deps.channelId ||
      !this.deps.openImproveThread ||
      cooling ||
      dailyLimit ||
      dedup
    ) {
      this.decisions.set(repo, 'observing');
      return;
    }

    if (velocity.phase === 'growing') {
      const channelId = this.deps.channelId;
      const envelope = this.envelope(channelId, snapshot.goal);
      try {
        const result = await this.deps.improve.run(
          {
            goal: snapshot.goal,
            repo,
            mode: 'apply',
            background: true,
            onPrOpened: (prUrl) => this.trackPr(repo, prUrl, snapshot.goal),
            username: 'disco',
            channelId,
            envelope,
          },
          (name, header, spec, mlir) =>
            this.deps.openImproveThread!(channelId, name, header, spec, mlir),
        );
        if (result.status === 'started' || result.status === 'ok') {
          this.saveAction(repo, at, 'apply', snapshot.sourceRoot, result.status, JSON.stringify(result));
          this.decisions.set(repo, 'apply');
        } else {
          this.decisions.set(repo, result.status);
        }
      } catch (error) {
        const detail = errorDetail(error);
        this.saveAction(repo, at, 'apply', snapshot.sourceRoot, 'error', detail);
        this.decisions.set(repo, 'error');
        this.deps.log?.('background RSI apply action failed', { repo, error: detail });
      }
      return;
    }

    if (velocity.phase === 'stalling' && this.recurseEnabled && this.deps.recurse && this.deps.openRecurseThread) {
      const channelId = this.deps.channelId;
      const feature = snapshot.goal.slice(0, 500);
      const envelope = this.envelope(channelId, feature);
      try {
        const result = await this.deps.recurse.start(
          {
            feature, source: this.recurseSource, repo, username: 'disco', channelId, envelope,
            onPrOpened: (prUrl) => this.trackPr(repo, prUrl, feature),
          },
          (name, header, spec) => this.deps.openRecurseThread!(channelId, name, header, spec),
        );
        if (result.status === 'started') {
          this.saveAction(repo, at, 'recurse', snapshot.sourceRoot, result.status, JSON.stringify(result));
          this.decisions.set(repo, 'recurse');
        } else {
          this.decisions.set(repo, result.status);
        }
      } catch (error) {
        const detail = errorDetail(error);
        this.saveAction(repo, at, 'recurse', snapshot.sourceRoot, 'error', detail);
        this.decisions.set(repo, 'error');
        this.deps.log?.('background RSI recurse action failed', { repo, error: detail });
      }
      return;
    }

    this.decisions.set(repo, 'observing');
  }

  private envelope(channelId: string, text: string): Envelope {
    return {
      id: `disco:autoimprove:${randomUUID()}`,
      bot: this.deps.botName,
      guildId: null,
      channelId,
      parentChannelId: channelId,
      threadId: null,
      userId: 'background',
      userName: 'disco',
      text,
      attachments: [],
      hops: 0,
    };
  }

  async stop(): Promise<void> {
    if (this.firstTimer) clearTimeout(this.firstTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    this.firstTimer = null;
    this.intervalTimer = null;
    await this.inFlight;
  }

  close(): void {
    this.db.close();
  }

  status(repoInput?: string) {
    const repo = repoInput ?? this.repos[0] ?? this.deps.improve.resolveRepo();
    const snapshots = this.recentSnapshots(repo);
    const velocity = this.velocity(snapshots);
    const lastSnapshot = snapshots.at(-1) ?? null;
    const lastAction = this.latestAction(repo);
    return {
      enabled: this.enabled,
      autoApply: this.autoApply,
      allowIncomplete: this.allowIncomplete,
      phase: this.decisions.get(repo) ?? 'idle',
      velocity: { ...velocity, window: this.velocityWindowTicks },
      lastSnapshot,
      cegarStatus: lastSnapshot?.cegarStatus ?? null,
      abstraction: this.storedAbstraction(repo),
      lastAction,
      actionsToday: this.actionsToday(repo, this.now()),
      decision: this.decisions.get(repo) ?? 'idle',
    };
  }

  apiStatus(repo?: string): ImproveApiStatus {
    const targetRepo = repo?.trim() || this.repos[0] || this.deps.improve.resolveRepo();
    const snapshots = this.recentSnapshots(targetRepo);
    const phase: ImproveStatusPhase = !this.enabled ? 'disabled' : this.velocity(snapshots).phase;
    const epochRow = this.db.prepare('SELECT COUNT(*) AS count FROM snapshots WHERE repo = ?').get(targetRepo) as Row;
    const epochCount = Number(epochRow.count);
    const epoch = Number.isFinite(epochCount) && epochCount > 0 ? Math.trunc(epochCount) : 0;
    const mode: ImproveStatusMode = !this.enabled ? 'disabled' : this.autoApply ? 'apply' : 'introspect';
    const latest = snapshots.at(-1);
    const lastSnapshot: ImproveApiSnapshot | null = latest
      ? {
          repo: latest.repo,
          at: latest.at,
          cegarStatus: latest.cegarStatus,
          sourceRoot: latest.sourceRoot,
          dahRoot: latest.dahRoot,
          loss: latest.loss,
          real: latest.real,
          spurious: latest.spurious,
          cycles: latest.cycles,
          files: latest.files,
          lines: latest.lines,
        }
      : null;
    const action = this.latestAction(targetRepo);
    const lastAction: ImproveApiAction | null = action
      ? {
          repo: action.repo,
          at: action.at,
          kind: action.kind,
          sourceRoot: action.sourceRoot,
          status: action.status,
        }
      : null;
    const heartbeatAt = this.lastHeartbeatAt ?? lastSnapshot?.at ?? null;
    return { phase, epoch, mode, heartbeatAt, lastSnapshot, lastAction };
  }
}

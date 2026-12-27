import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RustpadClient, type WebSocketFactory } from './rustpad.js';
import { writeEnsembleSurface, type PercivalNotebookCell } from './surface.js';
import {
  BoreTunnelManager,
  SshxSessionManager,
  type BoreTunnel,
  type SshxSession,
} from './tunnels.js';
import type { WorkspaceHandle, WorkspaceProvider } from './workspace.js';
import {
  DEFAULT_ENSEMBLE_MAX_ROOMS,
  DEFAULT_ENSEMBLE_ROOM_TTL_MS,
  ENSEMBLE_ROOM_ID,
  type EnsembleConfig,
  type EnsembleRoom,
  type EnsembleRoomStatus,
  type RustpadSnapshot,
} from './types.js';

interface RoomRow {
  id: string;
  channel_id: string;
  thread_id: string | null;
  topic: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  expires_at: number;
  participants: string;
  rustpad_doc_id: string;
  rustpad_url: string;
  status: string;
  bore_port: number | null;
  bore_url: string | null;
  sshx_url: string | null;
  percival_app_id: string | null;
  workspace_id: string | null;
}

export interface CreateRoomInput {
  channelId: string;
  threadId?: string | null;
  topic?: string;
  createdBy: string;
  roomId?: string;
}

export interface EnsembleManagerOptions {
  dbPath: string;
  config?: EnsembleConfig;
  publicBaseUrl: string;
  rustpadUrl?: string;
  boreServer?: string;
  boreSecret?: string;
  sshxServer?: string;
  tunnels?: BoreTunnelManager | null;
  sshx?: SshxSessionManager | null;
  workspaces?: WorkspaceProvider | null;
  createSocket?: WebSocketFactory;
  now?: () => number;
}

export class EnsembleManager {
  private readonly db: DatabaseSync;
  private readonly enabled: boolean;
  private readonly maxRooms: number;
  private readonly roomTtlMs: number;
  private readonly publicBaseUrl: string;
  private readonly rustpad: RustpadClient | null;
  private readonly tunnels: BoreTunnelManager | null;
  private readonly sshx: SshxSessionManager | null;
  private readonly workspaces: WorkspaceProvider | null;
  private readonly activeWorkspaces = new Map<string, WorkspaceHandle>();
  private readonly now: () => number;

  constructor(options: EnsembleManagerOptions) {
    this.db = new DatabaseSync(options.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS ensemble_rooms (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        thread_id TEXT,
        topic TEXT,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        participants TEXT NOT NULL,
        rustpad_doc_id TEXT NOT NULL,
        rustpad_url TEXT NOT NULL,
        status TEXT NOT NULL,
        bore_port INTEGER,
        bore_url TEXT,
        sshx_url TEXT,
        percival_app_id TEXT,
        workspace_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_ensemble_channel_status
        ON ensemble_rooms (channel_id, thread_id, status);
    `);
    this.enabled = options.config?.enabled !== false;
    this.maxRooms = options.config?.maxRooms ?? DEFAULT_ENSEMBLE_MAX_ROOMS;
    this.roomTtlMs = options.config?.roomTtlMs ?? DEFAULT_ENSEMBLE_ROOM_TTL_MS;
    this.publicBaseUrl = (options.config?.publicBaseUrl ?? options.publicBaseUrl).replace(/\/+$/, '');
    const padUrl = options.rustpadUrl ?? options.config?.rustpadUrl;
    this.rustpad = padUrl ? new RustpadClient(padUrl, { createSocket: options.createSocket }) : null;
    this.tunnels =
      options.tunnels !== undefined
        ? options.tunnels
        : options.boreServer
          ? new BoreTunnelManager({ server: options.boreServer, secret: options.boreSecret })
          : null;
    this.sshx =
      options.sshx !== undefined
        ? options.sshx
        : new SshxSessionManager({
            server: options.sshxServer,
            publicBaseUrl: this.publicBaseUrl,
            proxyViaApps: Boolean(options.sshxServer),
          });
    this.workspaces = options.workspaces ?? null;
    this.now = options.now ?? (() => Date.now());
  }

  closeDb(): void {
    this.tunnels?.closeAll();
    this.sshx?.closeAll();
    for (const handle of this.activeWorkspaces.values()) {
      void this.workspaces?.destroy(handle).catch(() => {});
    }
    this.activeWorkspaces.clear();
    this.db.close();
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  hasRustpad(): boolean {
    return this.rustpad !== null;
  }

  private releaseRoomResources(roomId: string): void {
    this.tunnels?.close(roomId);
    this.sshx?.close(roomId);
    const wsHandle = this.activeWorkspaces.get(roomId);
    if (wsHandle) {
      this.activeWorkspaces.delete(roomId);
      void this.workspaces?.destroy(wsHandle).catch(() => {});
    }
  }

  pruneExpired(): number {
    const t = this.now();
    const expired = this.db
      .prepare(`SELECT id FROM ensemble_rooms WHERE status = 'active' AND expires_at <= ?`)
      .all(t) as unknown as { id: string }[];
    if (expired.length === 0) return 0;
    for (const row of expired) {
      this.releaseRoomResources(row.id);
    }
    const res = this.db
      .prepare(`UPDATE ensemble_rooms SET status = 'closed', updated_at = ? WHERE status = 'active' AND expires_at <= ?`)
      .run(t, t);
    return Number(res.changes ?? 0);
  }

  ensureRoom(input: Omit<CreateRoomInput, 'roomId'>): EnsembleRoom | null {
    if (!this.enabled) return null;
    this.pruneExpired();
    const existing = this.findByChannel(input.channelId, input.threadId ?? null);
    if (existing && existing.status === 'active') {
      const t = this.now();
      const nextExpiry = Math.max(existing.expiresAt, t + this.roomTtlMs);
      this.db
        .prepare(`UPDATE ensemble_rooms SET expires_at = ?, updated_at = ? WHERE id = ?`)
        .run(nextExpiry, t, existing.id);
      return this.attach(existing.id, input.createdBy) ?? this.get(existing.id);
    }
    const activeCount = (
      this.db.prepare(`SELECT COUNT(*) AS c FROM ensemble_rooms WHERE status = 'active'`).get() as { c: number }
    ).c;
    if (activeCount >= this.maxRooms) return null;
    return this.create(input);
  }

  create(input: CreateRoomInput): EnsembleRoom {
    this.pruneExpired();
    const activeCount = (
      this.db.prepare(`SELECT COUNT(*) AS c FROM ensemble_rooms WHERE status = 'active'`).get() as { c: number }
    ).c;
    if (activeCount >= this.maxRooms) {
      throw new Error(`ensemble: max active rooms (${this.maxRooms}) reached; close an existing room first`);
    }
    const id = input.roomId ? input.roomId.trim().toLowerCase() : `ens-${randomBytes(4).toString('hex')}`;
    if (!ENSEMBLE_ROOM_ID.test(id)) {
      throw new Error(`ensemble: invalid room id "${id}" (expected 3-40 lowercase alphanumeric/hyphen chars)`);
    }
    const existing = this.get(id);
    if (existing && existing.status === 'active') {
      throw new Error(`ensemble: room "${id}" already exists`);
    }
    const t = this.now();
    const participants = [input.createdBy];
    const rustpadDocId = `${id}-${randomBytes(4).toString('hex')}`;
    const rustpadUrl = `${this.publicBaseUrl}/ensemble/pad/${encodeURIComponent(rustpadDocId)}`;
    const topic = input.topic?.trim() ? input.topic.trim().slice(0, 300) : null;
    this.db
      .prepare(`
        INSERT OR REPLACE INTO ensemble_rooms (
          id, channel_id, thread_id, topic, created_by, created_at, updated_at, expires_at,
          participants, rustpad_doc_id, rustpad_url, status,
          bore_port, bore_url, sshx_url, percival_app_id, workspace_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, NULL, NULL, NULL)
      `)
      .run(
        id,
        input.channelId,
        input.threadId ?? null,
        topic,
        input.createdBy,
        t,
        t,
        t + this.roomTtlMs,
        JSON.stringify(participants),
        rustpadDocId,
        rustpadUrl,
      );
    return this.get(id)!;
  }

  get(roomId: string): EnsembleRoom | null {
    const row = this.db.prepare(`SELECT * FROM ensemble_rooms WHERE id = ?`).get(roomId) as RoomRow | undefined;
    if (!row) return null;
    return this.toRoom(row);
  }

  findByChannel(channelId: string, threadId: string | null = null): EnsembleRoom | null {
    this.pruneExpired();
    const row = (
      threadId !== null
        ? this.db
            .prepare(
              `SELECT * FROM ensemble_rooms
               WHERE ((channel_id = ? AND thread_id = ?) OR (channel_id = ? AND thread_id IS NULL))
                 AND status = 'active'
               ORDER BY updated_at DESC LIMIT 1`,
            )
            .get(channelId, threadId, threadId)
        : this.db
            .prepare(
              `SELECT * FROM ensemble_rooms WHERE channel_id = ? AND thread_id IS NULL AND status = 'active' ORDER BY updated_at DESC LIMIT 1`,
            )
            .get(channelId)
    ) as RoomRow | undefined;
    return row ? this.toRoom(row) : null;
  }

  list(includeClosed = false): EnsembleRoom[] {
    this.pruneExpired();
    const rows = (
      includeClosed
        ? this.db.prepare(`SELECT * FROM ensemble_rooms ORDER BY updated_at DESC LIMIT 50`).all()
        : this.db.prepare(`SELECT * FROM ensemble_rooms WHERE status = 'active' ORDER BY updated_at DESC LIMIT 50`).all()
    ) as unknown as RoomRow[];
    return rows.map((row) => this.toRoom(row));
  }

  attach(roomId: string, participant: string): EnsembleRoom | null {
    const room = this.get(roomId);
    if (!room || room.status !== 'active') return null;
    const clean = participant.trim();
    if (!clean) return room;
    const participants = room.participants.includes(clean) ? room.participants : [...room.participants, clean];
    const t = this.now();
    this.db
      .prepare(`UPDATE ensemble_rooms SET participants = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(participants), t, roomId);
    return this.get(roomId);
  }

  updateFields(
    roomId: string,
    patch: Partial<Pick<EnsembleRoom, 'borePort' | 'boreUrl' | 'sshxUrl' | 'percivalAppId' | 'workspaceId'>>,
  ): EnsembleRoom | null {
    const room = this.get(roomId);
    if (!room) return null;
    const t = this.now();
    this.db
      .prepare(`
        UPDATE ensemble_rooms
        SET bore_port = ?, bore_url = ?, sshx_url = ?, percival_app_id = ?, workspace_id = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        patch.borePort !== undefined ? patch.borePort : (room.borePort ?? null),
        patch.boreUrl !== undefined ? patch.boreUrl : (room.boreUrl ?? null),
        patch.sshxUrl !== undefined ? patch.sshxUrl : (room.sshxUrl ?? null),
        patch.percivalAppId !== undefined ? patch.percivalAppId : (room.percivalAppId ?? null),
        patch.workspaceId !== undefined ? patch.workspaceId : (room.workspaceId ?? null),
        t,
        roomId,
      );
    return this.get(roomId);
  }

  close(roomId: string): EnsembleRoom | null {
    const room = this.get(roomId);
    if (!room) return null;
    this.releaseRoomResources(roomId);
    const t = this.now();
    this.db.prepare(`UPDATE ensemble_rooms SET status = 'closed', updated_at = ? WHERE id = ?`).run(t, roomId);
    return this.get(roomId);
  }

  async provisionWorkspace(roomId: string): Promise<{ room: EnsembleRoom; workspace: WorkspaceHandle }> {
    const room = this.requireActiveRoom(roomId);
    if (!this.workspaces || !this.workspaces.isAvailable()) {
      throw new Error('ensemble workspace provider is not configured (set SSH_HYPERVISOR_HOST or PI_SANDBOX_IMAGE).');
    }
    const existing = this.activeWorkspaces.get(room.id);
    if (existing) return { room, workspace: existing };
    const workspace = await this.workspaces.provision({ roomId: room.id });
    const current = this.get(room.id);
    if (!current || current.status !== 'active') {
      await this.workspaces.destroy(workspace).catch(() => {});
      throw new Error(`ensemble: room "${roomId}" closed during workspace provisioning`);
    }
    this.activeWorkspaces.set(room.id, workspace);
    const updated = this.updateFields(room.id, { workspaceId: `${workspace.backend}:${workspace.id}` })!;
    return { room: updated, workspace };
  }

  async openTunnel(roomId: string, localPort: number): Promise<{ room: EnsembleRoom; tunnel: BoreTunnel }> {
    const room = this.requireActiveRoom(roomId);
    if (!this.tunnels) throw new Error('bore tunnel relay is not configured (set BORE_SERVER).');
    const tunnel = await this.tunnels.open(room.id, localPort);
    const updated = this.updateFields(room.id, { borePort: tunnel.remotePort, boreUrl: tunnel.url })!;
    return { room: updated, tunnel };
  }

  async openTerminal(roomId: string, cwd?: string): Promise<{ room: EnsembleRoom; session: SshxSession }> {
    const room = this.requireActiveRoom(roomId);
    if (!this.sshx) throw new Error('sshx terminal manager is not configured.');
    const session = await this.sshx.open(room.id, cwd);
    const updated = this.updateFields(room.id, { sshxUrl: session.url })!;
    return { room: updated, session };
  }

  async publishSurface(
    roomId: string,
    publish: (dir: string, room: EnsembleRoom) => Promise<{ id: string; url: string }>,
    options: { title?: string; cells?: PercivalNotebookCell[] } = {},
  ): Promise<{ room: EnsembleRoom; appId: string; url: string }> {
    const room = this.requireActiveRoom(roomId);
    const dir = mkdtempSync(join(tmpdir(), `disco-surface-${room.id}-`));
    try {
      writeEnsembleSurface(dir, { room, title: options.title, cells: options.cells });
      const published = await publish(dir, room);
      const updated = this.updateFields(room.id, { percivalAppId: published.id })!;
      return { room: updated, appId: published.id, url: published.url };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async readPad(roomId: string): Promise<RustpadSnapshot> {
    const room = this.requireActiveRoom(roomId);
    if (!this.rustpad) throw new Error('ensemble: RUSTPAD_URL is not configured');
    return this.rustpad.read(room.rustpadDocId);
  }

  async appendPad(roomId: string, text: string, author?: string): Promise<RustpadSnapshot> {
    const room = this.requireActiveRoom(roomId);
    if (!this.rustpad) throw new Error('ensemble: RUSTPAD_URL is not configured');
    const snapshot = await this.rustpad.append(room.rustpadDocId, text, author);
    if (author) this.attach(roomId, author);
    return snapshot;
  }

  async replacePad(roomId: string, text: string): Promise<RustpadSnapshot> {
    const room = this.requireActiveRoom(roomId);
    if (!this.rustpad) throw new Error('ensemble: RUSTPAD_URL is not configured');
    return this.rustpad.replace(room.rustpadDocId, text);
  }

  private requireActiveRoom(roomId: string): EnsembleRoom {
    this.pruneExpired();
    const room = this.get(roomId);
    if (!room) throw new Error(`ensemble: room "${roomId}" not found`);
    if (room.status !== 'active') throw new Error(`ensemble: room "${roomId}" is closed`);
    return room;
  }

  private toRoom(row: RoomRow): EnsembleRoom {
    let participants: string[] = [];
    try {
      const parsed = JSON.parse(row.participants);
      if (Array.isArray(parsed)) participants = parsed.filter((v): v is string => typeof v === 'string');
    } catch {
      participants = [];
    }
    return {
      id: row.id,
      channelId: row.channel_id,
      threadId: row.thread_id,
      topic: row.topic,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
      participants,
      rustpadDocId: row.rustpad_doc_id,
      rustpadUrl: row.rustpad_url,
      status: row.status as EnsembleRoomStatus,
      borePort: row.bore_port,
      boreUrl: row.bore_url,
      sshxUrl: row.sshx_url,
      percivalAppId: row.percival_app_id,
      workspaceId: row.workspace_id,
    };
  }
}

export function formatEnsembleRoom(room: EnsembleRoom): string {
  const lines = [
    `**Ensemble \`${room.id}\`** (${room.status})${room.topic ? ` — ${room.topic}` : ''}`,
    `Pad (\`[A2A:nl]\`): ${room.rustpadUrl}`,
    `Participants: ${room.participants.join(', ') || 'none'}`,
  ];
  if (room.sshxUrl) lines.push(`Terminal (\`[A2A:code]\`): ${room.sshxUrl}`);
  if (room.boreUrl) lines.push(`Tunnel (\`[A2A]\`): ${room.boreUrl}`);
  if (room.workspaceId) lines.push(`Workspace (\`[/A]\`): \`${room.workspaceId}\``);
  if (room.percivalAppId) lines.push(`Surface (\`[A2H]\`): ${room.percivalAppId}`);
  return lines.join('\n');
}

export function formatEnsembleRoomList(rooms: EnsembleRoom[], maxLength = 1900): string {
  if (rooms.length === 0) return 'No active ensemble rooms.';
  const lines: string[] = [];
  let total = 0;
  for (let i = 0; i < rooms.length; i++) {
    const r = rooms[i]!;
    const topic = r.topic && r.topic.length > 100 ? `${r.topic.slice(0, 97)}...` : r.topic;
    const line = `- \`${r.id}\` (${r.status}, ${r.participants.length} participant${r.participants.length === 1 ? '' : 's'})${topic ? ` — ${topic}` : ''}`;
    const remaining = rooms.length - i;
    const suffix = `\n…and ${remaining} more`;
    if (lines.length > 0 && total + 1 + line.length + suffix.length > maxLength) {
      lines.push(`…and ${remaining} more`);
      break;
    }
    lines.push(line);
    total += (lines.length > 1 ? 1 : 0) + line.length;
  }
  return lines.join('\n').slice(0, maxLength);
}

const PAD_CONTEXT_MAX_CHARS = 4000;

export function ensembleTurnContext(room: EnsembleRoom, padText?: string): string {
  const lines = [
    `# Active Ensemble Room (${room.id})`,
    `- Collaborative pad ([A2A:nl] rustpad): ${room.rustpadUrl} (doc id: ${room.rustpadDocId})`,
    `- Participants: ${room.participants.join(', ') || 'none'}`,
  ];
  if (room.topic) lines.push(`- Topic: ${room.topic}`);
  if (room.sshxUrl) lines.push(`- Shared terminal ([A2A:code] sshx): ${room.sshxUrl}`);
  if (room.boreUrl) lines.push(`- Tunnel ([A2A] bore): ${room.boreUrl}`);
  if (room.workspaceId) lines.push(`- Workspace ([/A]): ${room.workspaceId}`);
  const trimmedPad = padText?.trim();
  if (trimmedPad) {
    const excerpt =
      trimmedPad.length > PAD_CONTEXT_MAX_CHARS
        ? `…\n${trimmedPad.slice(-PAD_CONTEXT_MAX_CHARS)}`
        : trimmedPad;
    lines.push('', '## Shared Pad Excerpt', excerpt);
  }
  return lines.join('\n');
}

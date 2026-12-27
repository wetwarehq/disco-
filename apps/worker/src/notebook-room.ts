import type { R2Like } from './handler.js';

export type OpComponent = number | string;
export type TextOp = OpComponent[];

export interface NotebookCell {
  id: string;
  title: string;
  kind: 'code' | 'markdown';
  source: string;
  outputs?: string[];
}

export interface NotebookSpec {
  version: 1;
  title: string;
  summary: string;
  cells: NotebookCell[];
  controls?: Record<string, unknown>;
}

export type NotebookOp =
  | { type: 'text'; cellId: string; op: TextOp }
  | { type: 'add_cell'; cell: NotebookCell; index?: number }
  | { type: 'delete_cell'; cellId: string }
  | { type: 'move_cell'; cellId: string; toIndex: number }
  | { type: 'control'; key: string; value: unknown }
  | { type: 'meta'; title?: string; summary?: string };

export interface PeerInfo {
  clientId: string;
  name: string;
  color: string;
}

interface HistoryEntry {
  revision: number;
  clientId: string;
  op: NotebookOp;
}

export interface PersistedRoom {
  revision: number;
  spec: NotebookSpec;
  history: HistoryEntry[];
}

const MAX_MESSAGE_BYTES = 128 * 1024;
const MAX_PEERS = 32;
const IDLE_TTL_MS = 24 * 60 * 60 * 1000;

function normalizeOp(op: TextOp): TextOp {
  const out: TextOp = [];
  for (const part of op) {
    if (part === 0 || part === '') continue;
    const prev = out[out.length - 1];
    if (typeof part === 'number' && typeof prev === 'number' && ((part > 0 && prev > 0) || (part < 0 && prev < 0))) {
      out[out.length - 1] = prev + part;
    } else if (typeof part === 'string' && typeof prev === 'string') {
      out[out.length - 1] = prev + part;
    } else {
      out.push(part);
    }
  }
  return out;
}

function baseLength(op: TextOp): number {
  let len = 0;
  for (const part of op) if (typeof part === 'number') len += Math.abs(part);
  return len;
}

function applyTextOp(text: string, op: TextOp): string {
  if (baseLength(op) !== text.length) throw new Error('OT length mismatch');
  const out: string[] = [];
  let idx = 0;
  for (const part of op) {
    if (typeof part === 'number') {
      if (part > 0) {
        out.push(text.slice(idx, idx + part));
        idx += part;
      } else {
        idx += -part;
      }
    } else {
      out.push(part);
    }
  }
  return out.join('');
}

function transformTextOp(a: TextOp, b: TextOp): [TextOp, TextOp] {
  if (baseLength(a) !== baseLength(b)) throw new Error('OT transform length mismatch');
  const aPrime: TextOp = [];
  const bPrime: TextOp = [];
  let ia = 0;
  let ib = 0;
  let ca: OpComponent | undefined = a[ia++];
  let cb: OpComponent | undefined = b[ib++];
  while (ca !== undefined || cb !== undefined) {
    if (typeof ca === 'string') {
      aPrime.push(ca);
      bPrime.push(ca.length);
      ca = a[ia++];
      continue;
    }
    if (typeof cb === 'string') {
      aPrime.push(cb.length);
      bPrime.push(cb);
      cb = b[ib++];
      continue;
    }
    if (ca === undefined || cb === undefined) throw new Error('OT transform exhausted');
    const la = Math.abs(ca);
    const lb = Math.abs(cb);
    const min = Math.min(la, lb);
    if (ca > 0 && cb > 0) {
      aPrime.push(min);
      bPrime.push(min);
    } else if (ca < 0 && cb > 0) {
      aPrime.push(-min);
    } else if (ca > 0 && cb < 0) {
      bPrime.push(-min);
    }
    ca = la === min ? a[ia++] : ca > 0 ? la - min : -(la - min);
    cb = lb === min ? b[ib++] : cb > 0 ? lb - min : -(lb - min);
  }
  return [normalizeOp(aPrime), normalizeOp(bPrime)];
}

export function applyNotebookOp(
  room: PersistedRoom,
  clientRevision: number,
  clientId: string,
  incoming: NotebookOp,
): { revision: number; op: NotebookOp } {
  if (clientRevision < 0 || clientRevision > room.revision) {
    throw new Error(`invalid revision ${clientRevision}`);
  }
  const oldestAvailableBase = room.history.length > 0 ? room.history[0]!.revision - 1 : room.revision;
  if (clientRevision < oldestAvailableBase) {
    throw new Error(`revision ${clientRevision} pruned from history; resync required`);
  }
  let op: NotebookOp = incoming;
  if (op.type === 'text') {
    const cellId = op.cellId;
    let textOp = normalizeOp(op.op);
    for (const entry of room.history) {
      if (entry.revision <= clientRevision) continue;
      if (entry.op.type === 'delete_cell' && entry.op.cellId === cellId) {
        throw new Error(`cell ${cellId} deleted`);
      }
      if (entry.op.type === 'text' && entry.op.cellId === cellId) {
        const [transformed] = transformTextOp(textOp, entry.op.op);
        textOp = transformed;
      }
    }
    const cell = room.spec.cells.find((c) => c.id === cellId);
    if (!cell) throw new Error(`unknown cell ${cellId}`);
    cell.source = applyTextOp(cell.source, textOp);
    op = { type: 'text', cellId, op: textOp };
  } else if (op.type === 'add_cell') {
    const newCell = op.cell;
    if (room.spec.cells.some((c) => c.id === newCell.id)) throw new Error('duplicate cell');
    const idx =
      op.index === undefined
        ? room.spec.cells.length
        : Math.max(0, Math.min(room.spec.cells.length, Math.floor(op.index)));
    room.spec.cells.splice(idx, 0, structuredClone(newCell));
  } else if (op.type === 'delete_cell') {
    const cellId = op.cellId;
    const idx = room.spec.cells.findIndex((c) => c.id === cellId);
    if (idx >= 0) room.spec.cells.splice(idx, 1);
  } else if (op.type === 'move_cell') {
    const cellId = op.cellId;
    const from = room.spec.cells.findIndex((c) => c.id === cellId);
    if (from >= 0) {
      const [cell] = room.spec.cells.splice(from, 1);
      const to = Math.max(0, Math.min(room.spec.cells.length, Math.floor(op.toIndex)));
      room.spec.cells.splice(to, 0, cell!);
    }
  } else if (op.type === 'control') {
    room.spec.controls = { ...(room.spec.controls ?? {}), [op.key]: op.value };
  } else if (op.type === 'meta') {
    if (op.title !== undefined) room.spec.title = op.title;
    if (op.summary !== undefined) room.spec.summary = op.summary;
  }
  room.revision += 1;
  room.history.push({ revision: room.revision, clientId, op });
  if (room.history.length > 500) room.history.splice(0, room.history.length - 500);
  // Keep history bounded well below Durable Object SQLite's 2 MiB value limit.
  const MAX_HISTORY_BYTES = 512 * 1024;
  while (room.history.length > 1 && JSON.stringify(room.history).length > MAX_HISTORY_BYTES) {
    room.history.shift();
  }
  return { revision: room.revision, op };
}

interface RoomEnv {
  BUCKET: R2Like;
}

interface HibernatingSocket {
  send(message: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

interface DurableObjectStorageLike {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  deleteAll(): Promise<void>;
  setAlarm(scheduledTime: number): Promise<void>;
}

interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
  acceptWebSocket(ws: HibernatingSocket): void;
  getWebSockets(): HibernatingSocket[];
}

export class NotebookRoom {
  private room: PersistedRoom | null = null;
  private appId: string | null = null;

  constructor(
    private readonly state: DurableObjectStateLike,
    private readonly env: RoomEnv,
  ) {}

  private async ensureRoom(appId: string): Promise<PersistedRoom | null> {
    this.appId = appId;
    if (this.room) return this.room;
    const stored = await this.state.storage.get<PersistedRoom>('room');
    if (stored) {
      this.room = stored;
      return stored;
    }
    const obj = await this.env.BUCKET.get(`apps/${appId}/notebook.json`);
    if (!obj?.body) return null;
    try {
      const spec = (await new Response(obj.body).json()) as NotebookSpec;
      if (!spec || !Array.isArray(spec.cells)) return null;
      this.room = { revision: 0, spec, history: [] };
      await this.state.storage.put('room', this.room);
      await this.state.storage.put('appId', appId);
      await this.state.storage.setAlarm(Date.now() + IDLE_TTL_MS);
      return this.room;
    } catch {
      return null;
    }
  }

  private peers(): PeerInfo[] {
    const out: PeerInfo[] = [];
    for (const ws of this.state.getWebSockets()) {
      const att = ws.deserializeAttachment() as PeerInfo | null;
      if (att?.clientId) out.push(att);
    }
    return out;
  }

  private broadcast(payload: unknown): void {
    const text = JSON.stringify(payload);
    for (const ws of this.state.getWebSockets()) {
      try {
        ws.send(text);
      } catch {
        // Ignore broken sockets; close handler cleans them up.
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const appId = url.searchParams.get('appId') ?? (await this.state.storage.get<string>('appId')) ?? '';
    if (!/^[a-z0-9-]{1,80}$/.test(appId)) {
      return new Response(JSON.stringify({ error: 'invalid app id' }), {
        status: 400,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }

    const room = await this.ensureRoom(appId);
    if (!room) {
      return new Response(JSON.stringify({ error: 'notebook not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }

    if (url.pathname.endsWith('/state')) {
      return new Response(JSON.stringify({ revision: room.revision, spec: room.spec, peers: this.peers() }), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response(JSON.stringify({ error: 'expected websocket upgrade' }), {
        status: 426,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }

    if (this.state.getWebSockets().length >= MAX_PEERS) {
      return new Response(JSON.stringify({ error: 'room full' }), {
        status: 429,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }

    const WebSocketPairCtor = (globalThis as unknown as { WebSocketPair: new () => { 0: WebSocket; 1: WebSocket } })
      .WebSocketPair;
    const pair = new WebSocketPairCtor();
    const client = pair[0];
    const server = pair[1] as unknown as HibernatingSocket;
    this.state.acceptWebSocket(server);
    await this.state.storage.setAlarm(Date.now() + IDLE_TTL_MS);
    return new Response(null, { status: 101, webSocket: client } as ResponseInit & { webSocket: WebSocket });
  }

  async webSocketMessage(ws: HibernatingSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== 'string') return;
    const appId = this.appId ?? (await this.state.storage.get<string>('appId')) ?? '';
    const room = await this.ensureRoom(appId);
    if (!room) return;
    if (raw.length > MAX_MESSAGE_BYTES) {
      ws.send(JSON.stringify({ type: 'resync', revision: room.revision, spec: room.spec }));
      return;
    }
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === 'hello') {
      const peer: PeerInfo = {
        clientId: typeof msg.clientId === 'string' && msg.clientId.length <= 40 ? msg.clientId : crypto.randomUUID(),
        name: typeof msg.name === 'string' && msg.name.trim() ? msg.name.trim().slice(0, 32) : 'Peer',
        color: typeof msg.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(msg.color) ? msg.color : '#7c8cff',
      };
      ws.serializeAttachment(peer);
      ws.send(JSON.stringify({ type: 'welcome', revision: room.revision, spec: room.spec, peers: this.peers() }));
      this.broadcast({ type: 'peers', peers: this.peers() });
      return;
    }

    if (msg.type === 'op' && typeof msg.revision === 'number' && msg.op && typeof msg.op === 'object') {
      const att = (ws.deserializeAttachment() as PeerInfo | null) ?? { clientId: 'anon', name: 'Peer', color: '#7c8cff' };
      try {
        const applied = applyNotebookOp(room, msg.revision, att.clientId, msg.op as NotebookOp);
        await this.state.storage.put('room', room);
        await this.state.storage.setAlarm(Date.now() + IDLE_TTL_MS);
        this.broadcast({
          type: 'op',
          revision: applied.revision,
          clientId: att.clientId,
          op: applied.op,
        });
      } catch {
        ws.send(JSON.stringify({ type: 'resync', revision: room.revision, spec: room.spec }));
      }
    }
  }

  async webSocketClose(): Promise<void> {
    this.broadcast({ type: 'peers', peers: this.peers() });
    if (this.state.getWebSockets().length === 0) {
      await this.state.storage.setAlarm(Date.now() + IDLE_TTL_MS);
    }
  }

  async webSocketError(): Promise<void> {
    this.broadcast({ type: 'peers', peers: this.peers() });
    if (this.state.getWebSockets().length === 0) {
      await this.state.storage.setAlarm(Date.now() + IDLE_TTL_MS);
    }
  }

  async alarm(): Promise<void> {
    if (this.state.getWebSockets().length > 0) {
      await this.state.storage.setAlarm(Date.now() + IDLE_TTL_MS);
      return;
    }
    this.room = null;
    await this.state.storage.deleteAll();
  }
}

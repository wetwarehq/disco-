import { describe, expect, it } from 'vitest';
import { COMMANDS } from '../src/discord/commands.js';
import { delegate, type Envelope } from '../src/envelope.js';
import {
  EnsembleManager,
  ensembleTurnContext,
  formatEnsembleRoom,
  formatEnsembleRoomList,
} from '../src/ensemble/rooms.js';
import {
  RustpadClient,
  applyOtOperation,
  buildAppendOperation,
  buildReplaceOperation,
  rustpadSocketUrl,
  type WebSocketLike,
} from '../src/ensemble/rustpad.js';
import { parseFleet } from '../src/fleet/config.js';
import { createHttpServer } from '../src/http/server.js';

function createFakeSocket(
  initialOps: unknown[] = [],
  sent: string[] = [],
  options: { sendInitialHistory?: boolean; ackEdits?: boolean } = {},
): (url: string) => WebSocketLike {
  const sendInitialHistory = options.sendInitialHistory ?? true;
  const ackEdits = options.ackEdits ?? true;
  return () => {
    const listeners: Record<string, Array<(event: { data: unknown }) => void>> = {};
    let rev = initialOps.length;
    const emit = (type: string, payload: { data: unknown }) => {
      for (const fn of listeners[type] ?? []) fn(payload);
    };
    const ws: WebSocketLike = {
      readyState: 1,
      send(data: string) {
        sent.push(data);
        const parsed = JSON.parse(data) as { Edit?: { revision: number; operation: unknown[] } };
        if (parsed.Edit) {
          if (ackEdits) {
            const start = rev;
            rev += 1;
            queueMicrotask(() => {
              emit('message', { data: JSON.stringify({ History: { start, operations: [parsed.Edit!.operation] } }) });
            });
          } else {
            queueMicrotask(() => {
              emit('close', { data: undefined });
            });
          }
        }
      },
      close() {
        // noop
      },
      addEventListener(type: string, listener: (event: any) => void) {
        listeners[type] = [...(listeners[type] ?? []), listener];
        if (type === 'message') {
          queueMicrotask(() => {
            emit('message', { data: JSON.stringify({ Identity: 42 }) });
            emit('message', { data: JSON.stringify({ Language: 'markdown' }) });
            if (sendInitialHistory) {
              emit('message', { data: JSON.stringify({ History: { start: 0, operations: initialOps } }) });
            }
          });
        }
      },
    };
    return ws;
  };
}

describe('rustpad OT protocol', () => {
  it('applies retain, insert, and delete components using Unicode code points (emoji-safe)', () => {
    expect(applyOtOperation('', ['hello world'])).toBe('hello world');
    expect(applyOtOperation('hello world', [6, 'disco', -5])).toBe('hello disco');
    expect(applyOtOperation('abcdef', [2, -2, 'XY', 2])).toBe('abXYef');
    // '🪩' is 1 Unicode scalar value (2 UTF-16 code units)
    expect(applyOtOperation('🪩 hi', [1, '!', 3])).toBe('🪩! hi');
    const emojiAppend = buildAppendOperation('🪩 hi', ' ok');
    expect(emojiAppend).toEqual([4, ' ok']);
    expect(applyOtOperation('🪩 hi', emojiAppend)).toBe('🪩 hi ok');
  });

  it('rejects out-of-bounds OT operations', () => {
    expect(() => applyOtOperation('hi', [5])).toThrow(/exceeds document length/);
    expect(() => applyOtOperation('hi', [1])).toThrow(/length mismatch/);
  });

  it('builds append and replace operations', () => {
    const appendOp = buildAppendOperation('abc', '\ndef');
    expect(applyOtOperation('abc', appendOp)).toBe('abc\ndef');
    const replaceOp = buildReplaceOperation('old text', 'new');
    expect(applyOtOperation('old text', replaceOp)).toBe('new');
  });

  it('derives ws/wss socket URLs for rustpad', () => {
    expect(rustpadSocketUrl('http://127.0.0.1:3030', 'ens-1234')).toBe('ws://127.0.0.1:3030/api/socket/ens-1234');
    expect(rustpadSocketUrl('https://apps.getwetware.xyz/pad', 'ens-1234')).toBe(
      'wss://apps.getwetware.xyz/pad/api/socket/ens-1234',
    );
  });

  it('reads and appends through RustpadClient, including untouched pads and rejected edits', async () => {
    const sent: string[] = [];
    const client = new RustpadClient('http://127.0.0.1:3030', {
      createSocket: createFakeSocket([['# Spec\n']], sent),
    });
    const snap = await client.read('ens-abc1');
    expect(snap).toEqual({ docId: 'ens-abc1', text: '# Spec\n', revision: 1, language: 'markdown' });

    const appended = await client.append('ens-abc1', 'Point 1', 'planner');
    expect(appended.revision).toBe(2);
    expect(appended.text).toContain('<!-- planner -->');
    expect(appended.text).toContain('Point 1');
    expect(sent).toHaveLength(1);
    const edit = JSON.parse(sent[0]!);
    expect(edit.Edit.revision).toBe(1);

    // Untouched pad where Rustpad sends Identity without History
    const emptySent: string[] = [];
    const emptyClient = new RustpadClient('http://127.0.0.1:3030', {
      createSocket: createFakeSocket([], emptySent, { sendInitialHistory: false }),
      emptyHistoryGraceMs: 5,
    });
    const emptySnap = await emptyClient.read('ens-new');
    expect(emptySnap.text).toBe('');
    const firstWrite = await emptyClient.append('ens-new', 'First line');
    expect(firstWrite.revision).toBe(1);
    expect(firstWrite.text).toBe('First line');

    // Rejected edit (server closes without echoing History)
    const rejectedClient = new RustpadClient('http://127.0.0.1:3030', {
      createSocket: createFakeSocket([['seed']], [], { ackEdits: false }),
    });
    await expect(rejectedClient.append('ens-rej', 'dropped')).rejects.toThrow(/closed before confirmation/);
  });
});

describe('EnsembleManager', () => {
  it('creates, attaches, lists, expires, and closes rooms in SQLite', () => {
    let clock = 1_000_000;
    const manager = new EnsembleManager({
      dbPath: ':memory:',
      publicBaseUrl: 'https://apps.getwetware.xyz',
      config: { maxRooms: 2, roomTtlMs: 120_000 },
      now: () => clock,
    });
    const room = manager.create({ channelId: '100', topic: 'Architecture', createdBy: 'mc', roomId: 'ens-alpha' });
    expect(room.id).toBe('ens-alpha');
    expect(room.rustpadDocId).toMatch(/^ens-alpha-[0-9a-f]{8}$/);
    expect(room.rustpadUrl).toBe(`https://apps.getwetware.xyz/ensemble/pad/${room.rustpadDocId}`);
    expect(manager.findByChannel('100')?.id).toBe('ens-alpha');

    // Recreated room slug gets a fresh Rustpad document ID
    manager.close('ens-alpha');
    const recreated = manager.create({ channelId: '100', topic: 'Architecture', createdBy: 'mc', roomId: 'ens-alpha' });
    expect(recreated.rustpadDocId).not.toBe(room.rustpadDocId);

    // Rooms created via /hook with --channel <threadId> are found in that thread
    const hookThreadRoom = manager.create({ channelId: 'thread-999', createdBy: 'hook', roomId: 'ens-thread' });
    expect(manager.findByChannel('parent-111', 'thread-999')?.id).toBe(hookThreadRoom.id);
    manager.close('ens-thread');

    const attached = manager.attach('ens-alpha', 'engineer')!;
    expect(attached.participants).toEqual(['mc', 'engineer']);
    expect(formatEnsembleRoom(attached)).toContain('ens-alpha');
    expect(ensembleTurnContext(attached)).toContain('rustpad');

    manager.create({ channelId: '200', createdBy: 'mc', roomId: 'ens-beta' });
    expect(() => manager.create({ channelId: '300', createdBy: 'mc', roomId: 'ens-gamma' })).toThrow(/max active rooms/);
    expect(formatEnsembleRoomList(manager.list())).toContain('ens-beta');

    // Long room lists stay within Discord's 2,000-character limit
    const manyRooms = Array.from({ length: 20 }, (_, i) => ({
      ...recreated,
      id: `ens-long-${i}`,
      topic: 'x'.repeat(300),
    }));
    expect(formatEnsembleRoomList(manyRooms).length).toBeLessThanOrEqual(1900);

    clock += 130_000;
    expect(manager.list()).toHaveLength(0);
    expect(manager.get('ens-alpha')?.status).toBe('closed');
    manager.closeDb();
  });

  it('propagates ensembleRoomId across delegated persona envelopes', () => {
    const base: Envelope = {
      id: 'm1',
      bot: 'disco',
      guildId: 'g1',
      channelId: 'c1',
      parentChannelId: 'c1',
      threadId: null,
      userId: 'u1',
      userName: 'mc',
      text: 'build it',
      attachments: [],
      ensembleRoomId: 'ens-alpha',
      hops: 0,
    };
    const delegated = delegate(base, 'engineer', 'do part 1', 0);
    expect(delegated?.ensembleRoomId).toBe('ens-alpha');
  });

  it('validates integrations.ensemble in fleet config', () => {
    const valid = parseFleet({
      bots: [{ name: 'disco', tokenEnv: 'DISCORD_TOKEN', role: 'bot', channels: [] }],
      integrations: { ensemble: { enabled: true, maxRooms: 4, roomTtlMs: 300_000, workspaceBackend: 'firecracker' } },
    });
    expect(valid.integrations?.ensemble?.workspaceBackend).toBe('firecracker');
    expect(() =>
      parseFleet({
        bots: [{ name: 'disco', tokenEnv: 'DISCORD_TOKEN', role: 'bot', channels: [] }],
        integrations: { ensemble: { maxRooms: 0 } },
      }),
    ).toThrow(/maxRooms/);
  });

  it('folds /ensemble out of Discord slash commands (background-only)', () => {
    expect(COMMANDS.find((c) => c.name === 'ensemble')).toBeUndefined();
  });

  it('auto-provisions, reuses, fails soft at capacity, and releases resources on expiry', async () => {
    let now = 1_000_000;
    const closedTunnels: string[] = [];
    const manager = new EnsembleManager({
      dbPath: ':memory:',
      publicBaseUrl: 'https://apps.getwetware.xyz',
      config: { enabled: true, maxRooms: 2, roomTtlMs: 60_000 },
      now: () => now,
      tunnels: {
        open: async () => ({
          roomId: 'r',
          localPort: 8080,
          publicUrl: 'https://t.trycloudflare.com',
          provider: 'cloudflared',
          startedAt: now,
        }),
        close: (roomId: string) => {
          closedTunnels.push(roomId);
        },
        closeAll: () => {},
        list: () => [],
      } as unknown as ConstructorParameters<typeof EnsembleManager>[0]['tunnels'],
    });
    try {
      const first = manager.ensureRoom({ channelId: 'c1', threadId: 't1', topic: 'First', createdBy: 'disco' });
      expect(first).not.toBeNull();
      now += 10_000;
      const reused = manager.ensureRoom({ channelId: 'c1', threadId: 't1', topic: 'Ignored', createdBy: 'planner' });
      expect(reused?.id).toBe(first?.id);
      expect(reused?.participants).toContain('planner');
      expect(reused?.expiresAt).toBe(now + 60_000);

      now += 1_000;
      const second = manager.ensureRoom({ channelId: 'c2', threadId: null, topic: 'Second', createdBy: 'disco' });
      expect(second).not.toBeNull();

      // Capacity is 2: ensuring a third room fails soft without evicting existing rooms
      now += 1_000;
      const third = manager.ensureRoom({ channelId: 'c3', threadId: null, topic: 'Third', createdBy: 'disco' });
      expect(third).toBeNull();
      expect(manager.list().map((r) => r.id).sort()).toEqual([first!.id, second!.id].sort());
      expect(closedTunnels).toEqual([]);

      // Advancing past TTL closes remaining rooms and releases their resources
      now += 120_000;
      const pruned = manager.pruneExpired();
      expect(pruned).toBe(2);
      expect(closedTunnels).toContain(first!.id);
      expect(closedTunnels).toContain(second!.id);
      expect(manager.list()).toEqual([]);
    } finally {
      manager.closeDb();
    }
  });

  it('skips background room provisioning when integrations.ensemble.enabled is false', () => {
    const manager = new EnsembleManager({
      dbPath: ':memory:',
      publicBaseUrl: 'https://apps.getwetware.xyz',
      config: { enabled: false },
    });
    try {
      expect(manager.isEnabled()).toBe(false);
      expect(manager.ensureRoom({ channelId: 'c1', threadId: null, topic: 'Off', createdBy: 'disco' })).toBeNull();
    } finally {
      manager.closeDb();
    }
  });

  it('destroys workspace immediately if room closes during async provisioning', async () => {
    const destroyed: string[] = [];
    let releaseProvision!: () => void;
    const manager = new EnsembleManager({
      dbPath: ':memory:',
      publicBaseUrl: 'https://apps.getwetware.xyz',
      workspaces: {
        isAvailable: () => true,
        provision: async ({ roomId }: { roomId: string }) => {
          await new Promise<void>((resolve) => {
            releaseProvision = resolve;
          });
          return { id: `ws-${roomId}`, backend: 'docker' as const, endpoint: 'local' };
        },
        destroy: async (handle: { id: string }) => {
          destroyed.push(handle.id);
        },
      } as unknown as ConstructorParameters<typeof EnsembleManager>[0]['workspaces'],
    });
    try {
      const room = manager.create({ roomId: 'ens-race', channelId: 'c1', topic: 'Race', createdBy: 'disco' });
      const pending = manager.provisionWorkspace(room.id);
      manager.close(room.id);
      releaseProvision();
      await expect(pending).rejects.toThrow(/closed during workspace provisioning/);
      expect(destroyed).toEqual(['ws-ens-race']);
    } finally {
      manager.closeDb();
    }
  });

  it('includes bounded shared pad excerpt in ensembleTurnContext', () => {
    const manager = new EnsembleManager({ dbPath: ':memory:', publicBaseUrl: 'https://apps.getwetware.xyz' });
    try {
      const room = manager.create({ roomId: 'ens-ctx', channelId: 'c1', topic: 'Ctx', createdBy: 'disco' });
      const ctx = ensembleTurnContext(room, 'hello shared pad');
      expect(ctx).toContain('## Shared Pad Excerpt');
      expect(ctx).toContain('hello shared pad');
    } finally {
      manager.closeDb();
    }
  });

  it('exposes ensemble lifecycle over /hook', async () => {
    const manager = new EnsembleManager({
      dbPath: ':memory:',
      publicBaseUrl: 'https://apps.getwetware.xyz',
      rustpadUrl: 'http://127.0.0.1:3030',
      createSocket: createFakeSocket([['seed']]),
    });
    const fleet = parseFleet({ bots: [{ name: 'disco', tokenEnv: 'T', role: 'r', channels: [] }] });
    const server = createHttpServer({
      fleet,
      answer: async () => ({ text: 'ok' }),
      hook: {
        token: 'secret-hook',
        research: null,
        analyze: null,
        linear: null,
        builds: null,
        recurse: null,
        openRecurseThread: null,
        image: null,
        video: null,
        canNotify: null,
        rubric: null,
        listRubrics: null,
        ensemble: manager,
        notify: null,
        notifyFile: null,
      },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const startRes = await fetch(`http://127.0.0.1:${port}/hook`, {
        method: 'POST',
        headers: { authorization: 'Bearer secret-hook', 'content-type': 'application/json' },
        body: JSON.stringify({ cmd: 'ensemble', args: { op: 'start', room: 'ens-hook1', topic: 'Sync' } }),
      });
      expect(startRes.status).toBe(200);
      const startBody = (await startRes.json()) as { room: { id: string } };
      expect(startBody.room.id).toBe('ens-hook1');

      const readRes = await fetch(`http://127.0.0.1:${port}/hook`, {
        method: 'POST',
        headers: { authorization: 'Bearer secret-hook', 'content-type': 'application/json' },
        body: JSON.stringify({ cmd: 'ensemble', args: { op: 'pad-read', room: 'ens-hook1' } }),
      });
      expect(readRes.status).toBe(200);
      const readBody = (await readRes.json()) as { output: string };
      expect(readBody.output).toBe('seed');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      manager.closeDb();
    }
  });
});

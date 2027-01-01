import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseFleet } from '../src/fleet/config.js';
import type { ImproveStatusProvider } from '../src/http/improve-status.js';
import { createHttpServer } from '../src/http/server.js';
import {
  BackgroundRsiService,
  type BackgroundRsiConfig,
  type BackgroundRsiDeps,
} from '../src/tools/background-rsi.js';
import type { ImproveService, ImproveSnapshot } from '../src/tools/improve.js';

const fleet = parseFleet({
  bots: [{ name: 'a', tokenEnv: 'TOKEN', role: 'builder', channels: [] }],
  defaults: { specbases: [] },
});
const STATUS_KEYS = ['epoch', 'heartbeatAt', 'lastAction', 'lastSnapshot', 'mode', 'phase'];
const SECRET_FIELDS = ['detail', 'token', 'secret', 'key'];
const LEAK = 'LEAK_CANARY_token_secret_key_detail';
const REPO = 'owner/repo';

const servers: Server[] = [];
const services: BackgroundRsiService[] = [];
const dirs: string[] = [];

function snapshot(root: string, loss = 0): ImproveSnapshot {
  return {
    repo: REPO,
    cegarStatus: 'converged',
    fixpointConverged: true,
    sourceRoot: root,
    dahRoot: `${root}-dah`,
    stats: {
      files: 3,
      skippedFiles: 0,
      truncated: false,
      totalLines: 20,
      totalBytes: 200,
      ops: 20,
      symbols: 4,
      imports: 3,
      calls: 2,
      effects: 1,
      dialects: { ts: 3 },
    },
    cycles: 4,
    coarseFindings: 1,
    real: 2,
    spurious: 1,
    loss: {
      falsePositiveRate: loss,
      coarseness: 0,
      loss,
      verified: 1,
      real: 2,
      spurious: 1,
    },
    abstraction: { generation: 0, symbolScopedFiles: [] },
    implications: [],
    traceRoot: 'f'.repeat(64),
    goal: 'Audit the lattice without changing behavior.',
  };
}

async function makeService(
  overrides: {
    config?: BackgroundRsiConfig;
    now?: () => number;
    roots?: string[];
    run?: ImproveService['run'];
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'disco-improve-status-'));
  dirs.push(dir);
  const roots = overrides.roots ?? ['root-a'];
  let index = 0;
  const improve = {
    resolveRepo: () => REPO,
    preflight: vi.fn(() => null),
    snapshot: vi.fn(async () => {
      const root = roots[Math.min(index, roots.length - 1)] ?? 'root-a';
      index += 1;
      return snapshot(root, 0.125);
    }),
    run: vi.fn(async () => {
      if (overrides.run) return overrides.run({} as Parameters<ImproveService['run']>[0]);
      return { status: 'started' as const };
    }),
  };
  const deps: BackgroundRsiDeps = {
    improve,
    recurse: {
      preflight: () => null,
      start: async () => {
        throw new Error('recurse should not run');
      },
    },
    openImproveThread: async () => ({ channelId: 'thread', send: async () => {} }),
    openRecurseThread: async () => ({ channelId: 'thread', send: async () => {} }),
    channelId: '123456789012345678',
    botName: 'disco',
    dbPath: join(dir, 'rsi.db'),
    ...(overrides.now ? { now: overrides.now } : {}),
    config: { repos: [REPO], cooldownMinutes: 0, maxPrsPerDay: 5, ...overrides.config },
    log: vi.fn(),
  };
  const service = new BackgroundRsiService(deps);
  services.push(service);
  return { dir, service, improve, deps };
}

async function listen(improveStatus?: ImproveStatusProvider) {
  const server = createHttpServer({
    fleet,
    answer: async () => ({ text: 'stub' }),
    ...(improveStatus ? { improveStatus } : {}),
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  servers.push(server);
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

function assertNoSecretFields(body: unknown, raw: string): void {
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      expect(SECRET_FIELDS).not.toContain(key);
      walk(value);
    }
  };
  walk(body);
  for (const field of SECRET_FIELDS) expect(raw).not.toContain(`"${field}"`);
  expect(raw).not.toContain(LEAK);
  expect(raw).not.toContain('Bearer leak-token');
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
  for (const service of services.splice(0)) service.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('GET /api/improve/status', () => {
  it('returns live allowlisted introspect state and forwards repo', async () => {
    const now = 1_700_000_000_000;
    const { service } = await makeService({
      config: { autoApply: false },
      now: () => now,
    });
    const seen: Array<string | undefined> = [];
    const url = await listen((repo) => {
      seen.push(repo);
      return service.apiStatus(repo);
    });

    const before = await fetch(`${url}/api/improve/status`, {
      headers: { authorization: 'Bearer leak-token' },
    });
    const beforeText = await before.text();
    const beforeBody = JSON.parse(beforeText) as Record<string, unknown>;
    expect(before.status).toBe(200);
    expect(Object.keys(beforeBody).sort()).toEqual(STATUS_KEYS);
    expect(beforeBody).toEqual({
      phase: 'warming',
      epoch: 0,
      mode: 'introspect',
      heartbeatAt: null,
      lastSnapshot: null,
      lastAction: null,
    });
    assertNoSecretFields(beforeBody, beforeText);
    expect(seen).toEqual([undefined]);

    await service.tick();
    const after = await fetch(`${url}/api/improve/status`);
    const afterBody = await after.json();
    expect(after.status).toBe(200);
    expect(Object.keys(afterBody).sort()).toEqual(STATUS_KEYS);
    expect(afterBody).toEqual({
      phase: 'warming',
      epoch: 1,
      mode: 'introspect',
      heartbeatAt: now,
      lastSnapshot: {
        repo: REPO,
        at: now,
        cegarStatus: 'converged',
        sourceRoot: 'root-a',
        dahRoot: 'root-a-dah',
        loss: 0.125,
        real: 2,
        spurious: 1,
        cycles: 4,
        files: 3,
        lines: 20,
      },
      lastAction: null,
    });
    expect(typeof afterBody.heartbeatAt).toBe('number');

    const other = await fetch(`${url}/api/improve/status?${new URLSearchParams({ repo: 'other/repo' })}`);
    expect(other.status).toBe(200);
    expect(await other.json()).toMatchObject({
      phase: 'warming',
      epoch: 0,
      mode: 'introspect',
      heartbeatAt: now,
      lastSnapshot: null,
      lastAction: null,
    });
    expect(seen.at(-1)).toBe('other/repo');

    const trimmed = await fetch(`${url}/api/improve/status?${new URLSearchParams({ repo: '  owner/repo  ' })}`);
    expect(trimmed.status).toBe(200);
    expect(await trimmed.json()).toMatchObject({ epoch: 1, lastSnapshot: { sourceRoot: 'root-a' } });
    expect(seen.at(-1)).toBe(REPO);

    const blank = await fetch(`${url}/api/improve/status?repo=%20%20`);
    expect(blank.status).toBe(200);
    expect(await blank.json()).toMatchObject({ epoch: 1 });
    expect(seen.at(-1)).toBeUndefined();

    const accepted = 'b'.repeat(200);
    const bordered = await fetch(`${url}/api/improve/status?${new URLSearchParams({ repo: ` ${accepted}` })}`);
    expect(bordered.status).toBe(200);
    expect(seen.at(-1)).toBe(accepted);

    const callsBeforeReject = seen.length;
    const rejected = await fetch(`${url}/api/improve/status?${new URLSearchParams({ repo: 'c'.repeat(201) })}`);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: 'invalid repo' });
    expect(seen).toHaveLength(callsBeforeReject);

    const health = await fetch(`${url}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
  });

  it('omits action detail after an apply tick', async () => {
    let now = 1_700_000_000_000;
    const { service, improve } = await makeService({
      config: { autoApply: true, stallTicks: 2 },
      now: () => now,
      roots: ['root-a', 'root-b'],
      run: async () => {
        throw new Error(`apply failed ${LEAK}`);
      },
    });
    const url = await listen((repo) => service.apiStatus(repo));

    const before = await fetch(`${url}/api/improve/status`);
    expect(before.status).toBe(200);
    expect(await before.json()).toMatchObject({
      phase: 'warming',
      epoch: 0,
      mode: 'apply',
      heartbeatAt: null,
      lastSnapshot: null,
      lastAction: null,
    });

    await service.tick();
    now = 1_700_000_000_100;
    await service.tick();

    const response = await fetch(`${url}/api/improve/status`, {
      headers: { authorization: 'Bearer leak-token' },
    });
    const raw = await response.text();
    const body = JSON.parse(raw) as {
      epoch: number;
      phase: string;
      mode: string;
      heartbeatAt: number;
      lastSnapshot: { sourceRoot: string; at: number };
      lastAction: Record<string, unknown>;
    };
    expect(response.status).toBe(200);
    expect(body.epoch).toBe(2);
    expect(body.phase).toBe('growing');
    expect(body.mode).toBe('apply');
    expect(body.heartbeatAt).toBe(now);
    expect(body.lastSnapshot).toMatchObject({ sourceRoot: 'root-b', at: now });
    expect(Object.keys(body.lastAction).sort()).toEqual(['at', 'kind', 'repo', 'sourceRoot', 'status']);
    expect(body.lastAction).toEqual({
      repo: REPO,
      at: now,
      kind: 'apply',
      sourceRoot: 'root-b',
      status: 'error',
    });
    expect(body.lastAction).not.toHaveProperty('detail');
    assertNoSecretFields(body, raw);
    expect(service.status().lastAction).toMatchObject({ status: 'error', detail: expect.stringContaining(LEAK) });
    expect(service.status().decision).toBe('error');
    expect(improve.run).toHaveBeenCalledTimes(1);
  });

  it('rejects non-GET and a missing provider', async () => {
    const provider = vi.fn((): ReturnType<ImproveStatusProvider> => ({
      phase: 'warming',
      epoch: 0,
      mode: 'introspect',
      heartbeatAt: null,
      lastSnapshot: null,
      lastAction: null,
    }));
    const url = await listen(provider);
    const posted = await fetch(`${url}/api/improve/status`, {
      method: 'POST',
      headers: { authorization: 'Bearer leak-token', 'content-type': 'application/json' },
      body: JSON.stringify({ token: LEAK, secret: 'x', detail: 'y', key: 'z' }),
    });
    expect(posted.status).toBe(405);
    expect(await posted.json()).toEqual({ error: 'method not allowed' });
    expect(provider).not.toHaveBeenCalled();

    const missing = await listen();
    const getMissing = await fetch(`${missing}/api/improve/status`, {
      headers: { authorization: 'Bearer leak-token' },
    });
    expect(getMissing.status).toBe(404);
    expect(await getMissing.json()).toEqual({ error: 'not found' });
    const postMissing = await fetch(`${missing}/api/improve/status`, { method: 'POST' });
    expect(postMissing.status).toBe(405);
    expect(await postMissing.json()).toEqual({ error: 'method not allowed' });
  });

  it('tracks epoch across the snapshot window, restarts, errors, and disabled mode', async () => {
    let now = 5_000;
    const clock = () => now;
    const { service, deps } = await makeService({
      config: { autoApply: false, velocityWindowTicks: 1, stallTicks: 3 },
      now: clock,
      roots: ['root-a', 'root-b', 'root-c'],
    });
    now = 5_001;
    await service.tick();
    now = 5_002;
    await service.tick();
    now = 5_003;
    await service.tick();
    expect(service.apiStatus()).toMatchObject({
      epoch: 3,
      phase: 'warming',
      mode: 'introspect',
      heartbeatAt: 5_003,
      lastSnapshot: { sourceRoot: 'root-c', at: 5_003 },
    });
    expect(service.apiStatus('other/repo').epoch).toBe(0);

    service.close();
    services.splice(services.indexOf(service), 1);
    const restarted = new BackgroundRsiService({ ...deps, now: () => 9_999 });
    services.push(restarted);
    expect(restarted.apiStatus()).toMatchObject({
      epoch: 3,
      heartbeatAt: 5_003,
      lastSnapshot: { sourceRoot: 'root-c', at: 5_003 },
    });

    let beats = 0;
    const failing = await makeService({
      config: { enabled: true, autoApply: false },
      now: () => {
        beats += 1;
        return 8_000 + beats;
      },
    });
    failing.improve.snapshot.mockRejectedValue(new Error(`tick failed ${LEAK}`));
    await failing.service.tick();
    const failed = failing.service.apiStatus();
    expect(failed.heartbeatAt).toBe(8_002);
    expect(failed.epoch).toBe(0);
    expect(failed.lastSnapshot).toBeNull();
    expect(JSON.stringify(failed)).not.toContain(LEAK);

    const disabled = await makeService({
      config: { enabled: false, autoApply: true },
      now: () => 4_000,
    });
    const disabledUrl = await listen((repo) => disabled.service.apiStatus(repo));
    const disabledBody = await (await fetch(`${disabledUrl}/api/improve/status`)).json();
    expect(disabledBody).toMatchObject({ phase: 'disabled', mode: 'disabled', epoch: 0, heartbeatAt: null });
    await disabled.service.tick();
    expect(disabled.service.apiStatus()).toMatchObject({
      phase: 'disabled',
      mode: 'disabled',
      epoch: 1,
      heartbeatAt: 4_000,
    });
  });
});

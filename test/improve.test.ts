import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { prettify } from '../src/discord/prettify.js';
import type { Envelope } from '../src/envelope.js';
import { parseFleet, type FleetConfig } from '../src/fleet/config.js';
import { compilePins } from '../src/lattice/core.js';
import { handleHookRequest, type HookDeps } from '../src/http/hook.js';
import { HttpError, sendJson } from '../src/http/shared.js';
import { DEFAULT_RSI_ENGINEERING_MODEL, DEFAULT_RSI_RESEARCH_MODEL, ImproveService, type ImproveIntrospectResult } from '../src/tools/improve.js';
import type { BuildRequest } from '../src/tools/build.js';
import type { BackgroundRsiService } from '../src/tools/background-rsi.js';
import type { RepoGitContext } from '../src/tools/repo-tools.js';

const envelope: Envelope = {
  id: 'test:improve:1',
  bot: 'disco',
  guildId: '111',
  channelId: '222',
  parentChannelId: '222',
  threadId: null,
  userId: '333',
  userName: 'tester',
  text: 'audit lattice',
  attachments: [],
  hops: 0,
};

function makeBuildsStub(allowed: string[] = ['wetwarehq/disco-']) {
  return {
    allowedRepos: () => allowed,
    preflight: vi.fn((repo: string) =>
      allowed.includes(repo) ? null : ({ status: 'disallowed' as const, allowed }),
    ),
    reserve: vi.fn(() => ({ status: 'busy' as const })),
    releaseReservation: vi.fn(),
    start: vi.fn(async () => ({ status: 'started' as const })),
  };
}

describe('ImproveService', () => {
  it('keeps RSI research on Gemini and engineering on Kimi latest', () => {
    expect(DEFAULT_RSI_RESEARCH_MODEL).toBe('openrouter/google/gemini-4-carbon');
    expect(DEFAULT_RSI_ENGINEERING_MODEL).toBe('openrouter/~moonshotai/kimi-latest');
  });

  it('loads fleet pins and rejects malformed rules', () => {
    const bots = [{ name: 'disco', tokenEnv: 'TOKEN', role: 'assistant' }];
    const pin = { id: 'no-read', source: 'human', description: 'Disable file reads', forbidTool: 'read' };
    expect(parseFleet({ bots }).pins).toBeUndefined();
    expect(compilePins(parseFleet({ bots, pins: [pin] }).pins ?? [])[0]?.check({ tool: 'read' })).toBe(false);
    expect(() => parseFleet({ bots, pins: [{ ...pin, forbidTool: undefined }] })).toThrow('invalid pin');
  });

  it('preflights introspect against allowedRepos and blocks apply in temp mode', async () => {
    const builds = makeBuildsStub(['wetwarehq/disco-']);
    const service = new ImproveService({
      researchModel: 'test/model',
      conversationModel: 'test/model',
      builds,
    });

    expect(service.preflight('wetwarehq/disco-', 'introspect')).toBeNull();
    expect(service.preflight('other/repo', 'introspect')).toEqual({
      status: 'disallowed',
      allowed: ['wetwarehq/disco-'],
    });

    const tempResult = await service.run({
      goal: 'refactor',
      mode: 'apply',
      username: 'tester',
      channelId: '222',
      envelope: { ...envelope, ephemeral: true },
      tempMode: true,
    });
    expect(tempResult).toEqual({ status: 'temp' });
  });

  it('derives snapshot goals from real high findings, cycles, hotspots, then audit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'disco-improve-snapshot-'));
    try {
      await mkdir(join(dir, 'src'), { recursive: true });
      const checkout = async <T>(
        _repo: { owner: string; name: string },
        _opts: { token?: string; workDir: string; timeoutMs?: number },
        fn: (root: string, context: RepoGitContext) => Promise<T>,
      ) => fn(dir, { env: {} });
      const service = new ImproveService({
        researchModel: 'test/model',
        conversationModel: 'test/model',
        builds: makeBuildsStub(),
        checkout,
      });
      await writeFile(join(dir, 'src/app.ts'), `import { execFile } from 'node:child_process';
export function input(req: { body: string }) {
  return run(req.body);
}
export function run(value: string) {
  return execFile('echo', [value]);
}
`);
      const real = await service.snapshot('wetwarehq/disco-');
      expect(real.goal).toBe('Remove the real untrusted-to-exec risk in src/app.ts without changing behavior.');

      await rm(join(dir, 'src/app.ts'));
      await writeFile(join(dir, 'src/a.ts'), `import './b.js';
export function a() { return 1; }
`);
      await writeFile(join(dir, 'src/b.ts'), `import './a.js';
export function b() { return 1; }
`);
      const cycle = await service.snapshot('wetwarehq/disco-');
      expect(cycle.goal).toBe('Break the dependency cycle src/a.ts -> src/b.ts without changing behavior.');

      await rm(join(dir, 'src/a.ts'));
      await rm(join(dir, 'src/b.ts'));
      await writeFile(join(dir, 'src/hot.ts'), `export function hot() {
${Array.from({ length: 50 }, () => '  const value = 1;').join('\n')}
  return 1;
}
`);
      const hotspot = await service.snapshot('wetwarehq/disco-');
      expect(hotspot.goal).toBe('Reduce complexity in src/hot.ts without changing behavior.');

      await rm(join(dir, 'src/hot.ts'));
      await mkdir(join(dir, 'test'), { recursive: true });
      await writeFile(join(dir, 'test/only.test.ts'), 'export const testValue = 1;\n');
      const audit = await service.snapshot('wetwarehq/disco-');
      expect(audit.goal).toBe('Complete a full lattice audit without changing behavior.');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([true, false])('checks finite admission before committing (regression=%s)', async (regression) => {
    const dir = await mkdtemp(join(tmpdir(), 'disco-improve-coarse-gate-'));
    try {
      await mkdir(join(dir, 'src'), { recursive: true });
      await writeFile(join(dir, 'src/original.ts'), `import { execFile } from 'node:child_process';
export function input(req: { body: string }) { return req.body; }
export function run() { return execFile('echo', ['safe']); }
`);
      const checkout = async <T>(
        _repo: { owner: string; name: string },
        _opts: { token?: string; workDir: string; timeoutMs?: number },
        fn: (root: string, context: RepoGitContext) => Promise<T>,
      ) => fn(dir, { env: {} });
      const replies: string[] = [];
      const builds = {
        ...makeBuildsStub(),
        reserve: () => ({ status: 'reserved' as const, reservation: Symbol('reservation') }),
        start: async (request: BuildRequest) => {
          await writeFile(join(dir, 'src/new.ts'), regression ? `import { execFile } from 'node:child_process';
export function input(req: { body: string }) { return req.body; }
export function run() { return execFile('echo', ['safe']); }
` : 'export const safe = 1;');
          await request.beforeCommit?.(dir, ['src/new.ts'], async () => null);
          return { status: 'started' as const };
        },
      };
      const service = new ImproveService({
        apiKey: 'test-key',
        researchModel: 'test/model',
        pins: compilePins([{ id: 'no-list', source: 'human', description: 'Block directory listing', forbidTool: 'list_files' }]),
        conversationModel: 'test/model',
        builds,
        checkout,
        fetchFn: async (_url, init) => {
          replies.push(String(init?.body));
          const message = replies.length === 1
            ? { tool_calls: [{ id: 'call1', type: 'function', function: { name: 'list_files', arguments: '{}' } }] }
            : { content: 'minimal spec' };
          return Response.json({ choices: [{ message }], usage: { cost: 0 } });
        },
      });
      const result = service.run({
        mode: 'apply',
        username: 'tester',
        channelId: '222',
        envelope,
      }, async () => ({ channelId: '999', send: async () => {} }));
      if (regression) {
        await expect(result).rejects.toThrow(
          /lattice regression blocked commit: 0 new cycle\(s\), 1 new high-severity taint finding\(s\)/,
        );
      } else {
        await expect(result).resolves.toEqual({ status: 'started' });
      }
      expect(replies[1]).toContain('blocked by pin: no-list');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('POST /hook improve', () => {
  const fleet: FleetConfig = parseFleet({
    bots: [{ name: 'disco', tokenEnv: 'DISCO_TOKEN', role: 'assistant' }],
    integrations: { github: { repos: ['wetwarehq/disco-'], eventsChannelId: '123456789012345678' } },
    defaults: { model: 'openrouter/test', specbases: [], linearTeam: null },
    concurrency: 1,
  });

  async function callHook(
    body: Record<string, unknown>,
    improve: HookDeps['improve'],
    rsi?: HookDeps['rsi'],
  ) {
    const deps: HookDeps = {
      token: 'secret-token',
      research: null,
      analyze: null,
      linear: null,
      builds: null,
      recurse: null,
      openRecurseThread: null,
      improve,
      openImproveThread: async () => ({ channelId: '999', send: async () => {} }),
      rsi,
      image: null,
      video: null,
      canNotify: async () => true,
      rubric: null,
      listRubrics: null,
      notify: null,
      notifyFile: null,
    };
    const server = createServer((req, res) => {
      void handleHookRequest(
        req,
        res,
        deps,
        {
          fleet,
          gate: {} as never,
          queue: {} as never,
          runAgent: async () => '',
        } as never,
        new Set<string>(),
      ).catch((err) => {
        if (err instanceof HttpError) sendJson(res, err.status, { error: err.message });
        else sendJson(res, 500, { error: String(err) });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no address');
    try {
      const response = await fetch(`http://127.0.0.1:${addr.port}/hook`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    } finally {
      server.close();
    }
  }

  it('returns 200 with MLIR lattice payload for introspect mode', async () => {
    const introspectResult: ImproveIntrospectResult = {
      status: 'ok',
      mode: 'introspect',
      repo: 'wetwarehq/disco-',
      dahRoot: 'a'.repeat(64),
      report: '# Lattice Introspection: wetwarehq/disco-',
      mlir: 'builtin.module @"wetwarehq/disco-" {}',
      stats: {
        files: 10,
        skippedFiles: 0,
        truncated: false,
        totalLines: 500,
        totalBytes: 12000,
        ops: 80,
        symbols: 25,
        imports: 12,
        calls: 30,
        effects: 2,
        dialects: { ts: 10 },
      },
      cycles: 0,
      taintFindings: 0,
    };
    const res = await callHook(
      { cmd: 'improve', args: { goal: 'check cycles', mode: 'introspect' } },
      {
        preflight: () => null,
        run: async () => introspectResult,
      },
    );
    expect(res.status).toBe(200);
    expect(res.json.dahRoot).toBe('a'.repeat(64));
    expect(res.json.cycles).toBe(0);
    expect(res.json.mlir).toContain('builtin.module');
  });

  it('returns 400 for invalid mode', async () => {
    const res = await callHook(
      { cmd: 'improve', args: { mode: 'destroy' } },
      { preflight: () => null, run: async () => ({ status: 'started' }) },
    );
    expect(res.status).toBe(400);
  });

  it('returns background status and loss snapshots from the improve hook', async () => {
    const state = {
      enabled: true,
      autoApply: true,
      allowIncomplete: true,
      phase: 'growing',
      velocity: { phase: 'growing', rootChanges: 2, window: 6 },
      lastSnapshot: {
        repo: 'wetwarehq/disco-',
        at: 1,
        cegarStatus: 'converged',
        sourceRoot: 'source',
        dahRoot: 'dah',
        loss: 0.125,
        real: 2,
        spurious: 1,
        cycles: 0,
        files: 3,
        lines: 100,
      },
      cegarStatus: 'converged',
      abstraction: { generation: 1, symbolScopedFiles: ['src/app.ts'] },
      lastAction: null,
      actionsToday: 0,
      decision: 'apply',
    } as const satisfies ReturnType<BackgroundRsiService['status']>;
    const status = vi.fn(() => state);
    const rsi = { status };

    const full = await callHook(
      { cmd: 'improve', args: { op: 'status', repo: 'wetwarehq/disco-' } },
      null,
      rsi,
    );
    expect(full.status).toBe(200);
    expect(full.json.lastSnapshot).toEqual(state.lastSnapshot);
    expect(status).toHaveBeenCalledWith('wetwarehq/disco-');

    const loss = await callHook({ cmd: 'improve', args: { op: 'loss' } }, null, rsi);
    expect(loss.status).toBe(200);
    expect(loss.json).toMatchObject({
      repo: 'wetwarehq/disco-',
      loss: 0.125,
      abstraction: { generation: 1, symbolScopedFiles: ['src/app.ts'] },
    });
  });

  it('rejects invalid improve operations and reports missing RSI status as unavailable', async () => {
    expect((await callHook({ cmd: 'improve', args: { op: 'apply' } }, null)).status).toBe(400);
    expect((await callHook({ cmd: 'improve', args: { op: 'status' } }, null)).status).toBe(503);
  });
});

describe('MLIR prettify and fleet config', () => {
  it('fences raw builtin.module MLIR blocks', () => {
    const raw = 'builtin.module @"wetwarehq/disco-" {\n  ts.file @src_index_ts {}\n}';
    expect(prettify(raw)).toContain('```mlir');
  });

  it('validates integrations.improve in fleet config', () => {
    const parsed = parseFleet({
      bots: [{ name: 'disco', tokenEnv: 'DISCO_TOKEN', role: 'assistant', rules: [] }],
      integrations: {
        improve: {
          enabled: true,
          defaultRepo: 'wetwarehq/disco-',
          repos: ['org/repo'],
          intervalMinutes: 60,
          autoApply: true,
          allowIncomplete: false,
          lossThreshold: 0.25,
          maxRefinementRounds: 4,
          velocityWindowTicks: 6,
          stallTicks: 3,
          cooldownMinutes: 360,
          maxPrsPerDay: 1,
          maxFiles: 500,
          maxFileBytes: 131072,
        },
        recurse: { enabled: true, source: 'agora' },
      },
      defaults: { model: 'openrouter/test', specbases: [], linearTeam: null },
      concurrency: 1,
    });
    expect(parsed.integrations?.improve?.defaultRepo).toBe('wetwarehq/disco-');
    expect(parsed.integrations?.improve?.maxRefinementRounds).toBe(4);
    expect(parsed.integrations?.improve?.allowIncomplete).toBe(false);
    expect(parsed.integrations?.recurse).toEqual({ enabled: true, source: 'agora' });

    expect(() =>
      parseFleet({
        bots: [{ name: 'disco', tokenEnv: 'DISCO_TOKEN', role: 'assistant', rules: [] }],
        integrations: { improve: { defaultRepo: 'not a repo' } },
        defaults: { model: 'openrouter/test', specbases: [], linearTeam: null },
        concurrency: 1,
      }),
    ).toThrow(/defaultRepo/);

    const invalidIntegrations = [
      { improve: { repos: ['not a repo'] } },
      { improve: { lossThreshold: 1.1 } },
      { improve: { allowIncomplete: 'yes' } },
      { improve: { intervalMinutes: 0 } },
      { improve: { intervalMinutes: 35_792 } },
      { improve: { cooldownMinutes: -1 } },
      { improve: { stallTicks: 1 } },
      { improve: { velocityWindowTicks: 1 } },
      { improve: { velocityWindowTicks: 2 } },
      { improve: { stallTicks: 7, velocityWindowTicks: 6 } },
      { recurse: { source: 'unknown' } },
    ];
    for (const integrations of invalidIntegrations) {
      expect(() =>
        parseFleet({
          bots: [{ name: 'disco', tokenEnv: 'DISCO_TOKEN', role: 'assistant', rules: [] }],
          integrations,
          defaults: { model: 'openrouter/test', specbases: [], linearTeam: null },
          concurrency: 1,
        }),
      ).toThrow(/integrations\.(improve|recurse)/);
    }
  });
});

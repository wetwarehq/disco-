import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { prettify } from '../src/discord/prettify.js';
import type { Envelope } from '../src/envelope.js';
import { parseFleet, type FleetConfig } from '../src/fleet/config.js';
import { handleHookRequest, type HookDeps } from '../src/http/hook.js';
import { HttpError, sendJson } from '../src/http/shared.js';
import { ImproveService, type ImproveIntrospectResult } from '../src/tools/improve.js';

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
});

describe('POST /hook improve', () => {
  const fleet: FleetConfig = parseFleet({
    bots: [{ name: 'disco', tokenEnv: 'DISCO_TOKEN', role: 'assistant' }],
    integrations: { github: { repos: ['wetwarehq/disco-'], eventsChannelId: '123456789012345678' } },
    defaults: { model: 'openrouter/test', specbases: [], linearTeam: null },
    concurrency: 1,
  });

  async function callHook(body: Record<string, unknown>, improve: HookDeps['improve']) {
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
        improve: { defaultRepo: 'wetwarehq/disco-', maxFiles: 500, maxFileBytes: 131072 },
      },
      defaults: { model: 'openrouter/test', specbases: [], linearTeam: null },
      concurrency: 1,
    });
    expect(parsed.integrations?.improve?.defaultRepo).toBe('wetwarehq/disco-');

    expect(() =>
      parseFleet({
        bots: [{ name: 'disco', tokenEnv: 'DISCO_TOKEN', role: 'assistant', rules: [] }],
        integrations: { improve: { defaultRepo: 'not a repo' } },
        defaults: { model: 'openrouter/test', specbases: [], linearTeam: null },
        concurrency: 1,
      }),
    ).toThrow(/defaultRepo/);
  });
});

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Envelope } from '../src/envelope.js';
import { parseFleet, type FleetConfig } from '../src/fleet/config.js';
import { createHttpServer, type AnswerResult, type HttpDeps } from '../src/http/server.js';
import type { HookDeps } from '../src/http/hook.js';
import type { BackgroundRsiService } from '../src/tools/background-rsi.js';
import type { Route } from '../src/router/rules.js';
import type { BuildRequest, BuildStartResult } from '../src/tools/build.js';
import type { ImageInput, ImageResult } from '../src/tools/image.js';
import type { ResearchOptions } from '../src/tools/research.js';
import type { VideoInput, VideoOptionsResult } from '../src/tools/video.js';
import { TasteService } from '../src/taste/index.js';
import type { RubricDef, RubricResult } from '../src/tools/rubrics.js';
import type { AnalyzeRunners } from '../src/tools/analyze.js';
import type { LinearOps } from '../src/tools/linear-ops.js';
import type { RecurseRequest, RecurseThreadOpener } from '../src/tools/recurse.js';
import { HostError } from '../src/host/service.js';
import type { HostRecord } from '../src/host/service.js';

const hookToken = 'test-hook-token';
const httpToken = 'test-http-token';
const defaultChannel = '1576533669923917885';
const fleet = parseFleet({
  bots: [{ name: 'disco', tokenEnv: 'DISCORD_TOKEN_DISCO', role: '', channels: [] }],
  integrations: { github: { eventsChannelId: defaultChannel, repos: ['org/repo'] } },
  defaults: { linearTeam: 'WET', specbases: ['org/repo'] },
});
const servers: Server[] = [];

function makeLinear() {
  return {
    createIssue: vi.fn(async () => ({ identifier: 'WET-123', url: 'https://linear.app/issue/WET-123' })),
    comment: vi.fn(async () => ({ url: 'https://linear.app/comment/1' })),
  };
}

function makeHookDeps(overrides: Partial<HookDeps> = {}): HookDeps {
  return {
    token: hookToken,
    research: null,
    analyze: null,
    linear: null,
    builds: null,
    recurse: null,
    openRecurseThread: null,
    image: null,
    video: null,
    canNotify: vi.fn(async () => true),
    rubric: null,
    listRubrics: null,
    notify: vi.fn(async () => {}),
    notifyFile: vi.fn(async () => {}),
    ...overrides,
  };
}

async function listen(options: {
  hook?: Partial<HookDeps> | null;
  fleet?: FleetConfig;
  answer?: HttpDeps['answer'];
  parse?: HttpDeps['parse'];
} = {}) {
  const answer =
    options.answer ??
    (async (_envelope: Envelope, _route: Route): Promise<AnswerResult> => ({ text: 'stub reply' }));
  const server = createHttpServer({
    token: httpToken,
    fleet: options.fleet ?? fleet,
    answer,
    ...(options.parse ? { parse: options.parse } : {}),
    ...(options.hook === null ? {} : { hook: makeHookDeps(options.hook) }),
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
  servers.push(server);
  const address = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${address.port}` };
}

function postHook(
  url: string,
  body: unknown,
  options: { auth?: boolean; accept?: string } = {},
): Promise<Response> {
  return fetch(`${url}/hook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(options.auth === false ? {} : { authorization: `Bearer ${hookToken}` }),
      ...(options.accept ? { accept: options.accept } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function jsonError(response: Response, status: number, error: string): Promise<void> {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error });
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
  vi.restoreAllMocks();
});

describe('POST /hook', () => {
  it('returns background improve status/loss and rejects invalid operations', async () => {
    const state = {
      enabled: true,
      autoApply: true,
      allowIncomplete: true,
      phase: 'growing',
      velocity: { phase: 'growing', rootChanges: 1, window: 6 },
      lastSnapshot: {
        repo: 'org/repo',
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
    const status = vi.fn((_repo?: string) => state);
    const { url } = await listen({ hook: { rsi: { status } } });

    const full = await postHook(
      url,
      { cmd: 'improve', args: { op: 'status', repo: 'org/repo' } },
      { accept: 'application/json' },
    );
    expect(full.status).toBe(200);
    expect(await full.json()).toMatchObject({ lastSnapshot: state.lastSnapshot });
    expect(status).toHaveBeenCalledWith('org/repo');

    const loss = await postHook(
      url,
      { cmd: 'improve', args: { op: 'loss' } },
      { accept: 'application/json' },
    );
    expect(loss.status).toBe(200);
    expect(await loss.json()).toMatchObject({
      repo: 'org/repo',
      loss: 0.125,
      abstraction: state.abstraction,
    });

    await jsonError(
      await postHook(url, { cmd: 'improve', args: { op: 'apply' } }),
      400,
      'op must be status or loss',
    );
  });

  it('asks for approval of a wallet payment in the given channel', async () => {
    const terms = { url: 'https://shop.example/a', network: 'eip155:8453', asset: '0x', payTo: '0x', amount: 15000, maxTimeoutSeconds: 300 };
    const requestPayment = vi.fn(async () => ({
      id: 'p1', terms, requestedBy: '1', status: 'pending' as const, transaction: null, expiresAt: 0,
    }));
    const { url } = await listen({ hook: { requestPayment } });
    const args = { op: 'pay', url: terms.url };
    const missing = await postHook(url, { cmd: 'wallet', args });
    expect(missing.status).toBe(400);
    const response = await postHook(url, { cmd: 'wallet', args, channel: defaultChannel }, { accept: 'application/json' });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ payment: { id: 'p1', status: 'pending' } });
    expect(requestPayment).toHaveBeenCalledExactlyOnceWith(defaultChannel, terms.url);
  });

  it('requests host commands and returns status records', async () => {
    const request: HostRecord = {
      id: 'h1',
      command: 'id',
      keys: ['FOO_TOKEN'],
      requestedBy: '1',
      status: 'pending',
      createdAt: 10,
      expiresAt: 20,
    };
    const complete: HostRecord = {
      ...request,
      status: 'done',
      approvedBy: '2',
      result: { code: 0, signal: null, timedOut: false, truncated: false, output: 'uid=0' },
    };
    const requestHost = vi.fn(async () => request);
    const hostStatus = vi.fn((id: string) => (id === 'h1' ? complete : undefined));
    const { url } = await listen({ hook: { requestHost, hostStatus } });
    const args = { op: 'run', command: 'id', keys: 'FOO_TOKEN, BAR_KEY' };
    expect((await postHook(url, { cmd: 'host', args })).status).toBe(400);
    const response = await postHook(
      url,
      { cmd: 'host', args, channel: defaultChannel },
      { accept: 'application/json' },
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      request: { id: 'h1', status: 'pending', expiresAt: 20 },
      output: 'Waiting for approval in Discord: h1',
    });
    expect(requestHost).toHaveBeenCalledExactlyOnceWith(defaultChannel, 'id', ['FOO_TOKEN', 'BAR_KEY']);

    await jsonError(
      await postHook(url, { cmd: 'host', args: { op: 'status', id: 'missing' } }),
      404,
      'host request not found',
    );
    const status = await postHook(
      url,
      { cmd: 'host', args: { op: 'status', id: 'h1' } },
      { accept: 'application/json' },
    );
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      request: {
        command: 'id',
        keys: ['FOO_TOKEN'],
        status: 'done',
        approvedBy: '2',
        result: { code: 0, output: 'uid=0' },
      },
    });
    const textStatus = await postHook(url, { cmd: 'host', args: { op: 'status', id: 'h1' } }, { accept: 'text/plain' });
    expect(await textStatus.text()).toBe('Host command h1: done (exit code 0).\nuid=0');
    expect(hostStatus).toHaveBeenCalledWith('h1');
  });

  it('returns 503 when host commands are not configured and maps HostError to 400', async () => {
    const { url } = await listen();
    await jsonError(
      await postHook(url, { cmd: 'host', args: { op: 'run', command: 'id' }, channel: defaultChannel }),
      503,
      'host commands are not configured',
    );
    await jsonError(
      await postHook(url, { cmd: 'host', args: { op: 'status', id: 'h1' } }),
      503,
      'host commands are not configured',
    );
    const configured = await listen({
      hook: {
        requestHost: async () => {
          throw new HostError('invalid command');
        },
      },
    });
    await jsonError(
      await postHook(
        configured.url,
        { cmd: 'host', args: { op: 'run', command: 'id', keys: ['FOO_KEY'] }, channel: defaultChannel },
      ),
      400,
      'invalid command',
    );
  });

  it('asks for approval of a wallet invest run in the given channel', async () => {
    const terms = { ticker: 'WETH', chain: 'base' as const, token: '0x', decimals: 18, amount: 5_000_000, expectedOut: '1', minOut: '1', maxHops: 3, hops: [] };
    const requestInvest = vi.fn(async () => ({
      id: 'r1', terms, requestedBy: '1', status: 'pending' as const, transaction: null, received: null, expiresAt: 0,
    }));
    const { url } = await listen({ hook: { requestInvest } });
    const args = { op: 'invest', ticker: 'WETH', budget_usd: '5', max_hops: '2' };
    expect((await postHook(url, { cmd: 'wallet', args })).status).toBe(400);
    expect((await postHook(url, { cmd: 'wallet', args: { ...args, budget_usd: 'lots' }, channel: defaultChannel })).status).toBe(400);
    const response = await postHook(url, { cmd: 'wallet', args, channel: defaultChannel }, { accept: 'application/json' });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ run: { id: 'r1', status: 'pending' }, output: expect.stringContaining('$5.00 into WETH') });
    expect(requestInvest).toHaveBeenCalledExactlyOnceWith(defaultChannel, { ticker: 'WETH', budgetUsd: 5, maxHops: 2 });
  });

  it('hides an unset token, rejects other methods, and authenticates with a bearer token', async () => {
    const unconfigured = await listen({ hook: { token: undefined } });
    await jsonError(await fetch(`${unconfigured.url}/hook`), 404, 'not found');

    const configured = await listen();
    await jsonError(await fetch(`${configured.url}/hook`), 405, 'method not allowed');
    await jsonError(await postHook(configured.url, { cmd: 'ask', args: { text: 'hello' } }, { auth: false }), 401, 'unauthorized');
  });

  it('returns parsed page Markdown as context_md for hook asks', async () => {
    const parsed = {
      url: 'https://example.com/page',
      title: 'Example page',
      pages: [{ url: 'https://example.com/page', title: 'Example page', markdown: 'Page body' }],
      markdown: '# Example page\n\nPage body',
      truncated: false,
    };
    const answer = vi.fn(async (_envelope: Envelope) => ({ text: 'answer text' }));
    const { url } = await listen({ answer, parse: async () => parsed });
    const response = await postHook(url, {
      cmd: 'ask',
      args: { text: 'Explain https://example.com/page', session: 'parsed', bot: 'disco' },
    });

    expect(await response.json()).toMatchObject({
      ok: true,
      cmd: 'ask',
      reply: 'answer text',
      context_md: parsed.markdown,
    });
    expect(answer.mock.calls[0]?.[0].context).toMatchObject({ url: parsed.url, markdown: parsed.markdown });
  });

  it('validates JSON, command, channel, and research issue IDs before running tools', async () => {
    const research = vi.fn(async () => ({ text: 'must not run' }));
    const { url } = await listen({ hook: { research } });
    await jsonError(await postHook(url, '{'), 400, 'invalid JSON');
    await jsonError(await postHook(url, { cmd: 'unknown' }), 400, 'unknown command');
    await jsonError(await postHook(url, { cmd: 'ask', args: { text: 'hello' }, channel: '123' }), 400, 'invalid channel');
    await jsonError(
      await postHook(url, { cmd: 'research', args: { subject: 'paper', issue: 'wet198' } }),
      400,
      'invalid issue',
    );
    expect(research).not.toHaveBeenCalled();
  });

  it('runs ask through the shared HTTP path and echoes the reply', async () => {
    const app = { id: 'demo-app', url: 'https://apps.example/a/demo-app/' };
    const answer = vi.fn(async (_envelope: Envelope, _route: Route) => ({ text: 'answer text', app }));
    const notify = vi.fn(async () => {});
    const { url } = await listen({ answer, hook: { notify } });

    const response = await postHook(
      url,
      { cmd: 'ask', args: { text: 'what is WET-198?', session: 'terminal', bot: 'disco' }, channel: defaultChannel },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, cmd: 'ask', reply: 'answer text', app, echo: 'sent' });
    expect(answer).toHaveBeenCalledOnce();
    expect(answer.mock.calls[0]![0]).toMatchObject({
      bot: 'disco',
      channelId: 'http-terminal',
      text: 'what is WET-198?',
      userName: 'http',
    });
    expect(notify).toHaveBeenCalledWith(
      defaultChannel,
      '**ask (hook):** what is WET-198?\n\nanswer text\n\nApp: https://apps.example/a/demo-app/',
    );
  });

  it('shares ask busy sessions with POST /ask', async () => {
    let release!: () => void;
    let markStarted!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const answer = vi.fn(async () => {
      markStarted();
      await pending;
      return { text: 'done' };
    });
    const { url } = await listen({ answer });
    const first = postHook(url, { cmd: 'ask', args: { text: 'first', session: 'same' } });
    await started;
    const busy = await fetch(`${url}/ask`, {
      method: 'POST',
      headers: { authorization: `Bearer ${httpToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'second', session: 'same' }),
    });
    await jsonError(busy, 409, 'busy');
    release();
    expect((await first).status).toBe(200);
    expect(answer).toHaveBeenCalledOnce();
  });

  it('returns primary text for text/plain negotiation', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { url } = await listen({
      hook: {
        research: vi.fn(async () => ({ text: 'full report' })),
        notifyFile: vi.fn(async () => {
          throw new Error('Discord unavailable');
        }),
      },
    });
    const response = await postHook(
      url,
      { cmd: 'research', args: { subject: 'agentic routing' }, channel: defaultChannel },
      { accept: 'text/plain' },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/plain');
    expect(response.headers.get('x-disco-echo')).toBe('failed');
    expect(await response.text()).toBe('full report');
    expect(log).toHaveBeenCalledWith('http /hook echo failed:', 'Discord unavailable');
  });

  it('runs quick and default-deep research, validating issue IDs before execution', async () => {
    const context = {
      url: 'https://example.com/page',
      title: 'Page title',
      pages: 1,
      markdown: '# Page title\n\nPage body',
      fileName: 'context-example.com-page-title.md',
    };
    const research = vi.fn(async (subject: string, _options?: ResearchOptions) => ({
      text: `report for ${subject}`,
      context,
    }));
    const linear = makeLinear();
    const { url } = await listen({ hook: { research, linear } });

    const deep = await postHook(url, {
      cmd: 'research',
      args: { subject: 'agentic routing', issue: 'wet-123' },
    });
    expect(deep.status).toBe(200);
    expect(await deep.json()).toEqual({
      ok: true,
      cmd: 'research',
      report: 'report for agentic routing',
      context_md: context.markdown,
      linear: { url: 'https://linear.app/comment/1' },
    });
    expect(research).toHaveBeenNthCalledWith(1, 'agentic routing', { depth: 'deep' });
    expect(linear.comment).toHaveBeenCalledWith(
      'WET-123',
      'report for agentic routing\n\n— requested via disco hook',
    );

    const quick = await postHook(url, { cmd: 'research', args: { subject: 'terminal agents', depth: 'quick' } });
    expect(quick.status).toBe(200);
    expect(research).toHaveBeenNthCalledWith(2, 'terminal agents', { depth: 'quick' });
  });

  it('runs investigate through its own runner and reports it unavailable without a key', async () => {
    const investigate = vi.fn(async (subject: string, _options?: ResearchOptions) => ({ text: `review of ${subject}` }));
    const research = vi.fn(async () => ({ text: 'must not run' }));
    const { url } = await listen({ hook: { research, investigate } });
    const ok = await postHook(url, { cmd: 'investigate', args: { subject: 'gene drives', depth: 'quick' } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, cmd: 'investigate', report: 'review of gene drives' });
    expect(investigate).toHaveBeenCalledWith('gene drives', { depth: 'quick' });
    expect(research).not.toHaveBeenCalled();

    const missing = await listen({ hook: { research } });
    const unavailable = await postHook(missing.url, { cmd: 'investigate', args: { subject: 'gene drives' } });
    expect(unavailable.status).toBeGreaterThanOrEqual(400);
  });

  it('attributes optional research comments through LinearOps', async () => {
    const linearOps = { comment: vi.fn(async () => ({ url: 'https://linear.app/comment/2' })) } as unknown as LinearOps;
    const { url } = await listen({
      hook: {
        research: vi.fn(async () => ({ text: 'finished report' })),
        linearOps,
      },
    });

    const response = await postHook(url, {
      cmd: 'research',
      args: { subject: 'agentic routing', issue: 'wet-123' },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ linear: { url: 'https://linear.app/comment/2' } });
    expect(linearOps.comment).toHaveBeenCalledWith(
      { name: 'hook' },
      'WET-123',
      'finished report',
    );
  });

  it('keeps the research report when its optional Linear comment fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const linear = makeLinear();
    linear.comment.mockRejectedValueOnce(new Error('private Linear failure'));
    const { url } = await listen({
      hook: {
        research: vi.fn(async () => ({ text: 'finished report' })),
        linear,
      },
    });

    const response = await postHook(url, {
      cmd: 'research',
      args: { subject: 'agentic routing', issue: 'WET-123' },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      cmd: 'research',
      report: 'finished report',
      linearError: 'Linear comment failed',
    });
    expect(log).toHaveBeenCalledWith('http /hook research Linear comment failed:', 'private Linear failure');
  });

  it('attaches research reports to Discord using the shared filename', async () => {
    const notifyFile = vi.fn(async () => {});
    const { url } = await listen({
      hook: { research: vi.fn(async () => ({ text: 'the complete report' })), notifyFile },
    });
    const response = await postHook(url, {
      cmd: 'research',
      args: { subject: 'Neural systems' },
      channel: defaultChannel,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ echo: 'sent' });
    expect(notifyFile).toHaveBeenCalledWith(defaultChannel, '**Research (hook):** Neural systems', {
      attachment: Buffer.from('the complete report'),
      name: 'research-neural-systems.md',
    });
  });

  it('returns echo failed without failing a successful command', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const notify = vi.fn(async () => {
      throw new Error('Discord unavailable');
    });
    const { url } = await listen({ hook: { notify } });
    const response = await postHook(url, {
      cmd: 'ask',
      args: { text: 'hello' },
      channel: defaultChannel,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ reply: 'stub reply', echo: 'failed' });
    expect(log).toHaveBeenCalledWith('http /hook echo failed:', 'Discord unavailable');
  });

  it('creates Linear issues with the fleet team and comments on validated issue IDs', async () => {
    const linear = makeLinear();
    const { url } = await listen({ hook: { linear } });

    const created = await postHook(url, {
      cmd: 'issue',
      args: { title: 'A new issue', description: 'Description text' },
    });
    expect(created.status).toBe(200);
    expect(await created.json()).toEqual({
      ok: true,
      cmd: 'issue',
      identifier: 'WET-123',
      url: 'https://linear.app/issue/WET-123',
    });
    expect(linear.createIssue).toHaveBeenCalledWith({
      teamKey: 'WET',
      title: 'A new issue',
      description: 'Description text',
    });

    const noDescription = await postHook(url, { cmd: 'issue', args: { title: 'No description' } });
    expect(noDescription.status).toBe(200);
    expect(linear.createIssue).toHaveBeenNthCalledWith(2, {
      teamKey: 'WET',
      title: 'No description',
      description: '',
    });

    const comment = await postHook(url, { cmd: 'comment', args: { issue: 'wet-123', text: 'A comment' } });
    expect(comment.status).toBe(200);
    expect(await comment.json()).toEqual({
      ok: true,
      cmd: 'comment',
      url: 'https://linear.app/comment/1',
    });
    expect(linear.comment).toHaveBeenCalledWith('WET-123', 'A comment');
  });

  it('routes Linear operations, returns primary text and validates operation arguments', async () => {
    const ops = {
      update: vi.fn(async () => ({
        identifier: 'WET-198',
        url: 'https://linear.app/issue/WET-198',
        summary: ['assignee → none', 'project → none'],
      })),
    } as unknown as LinearOps;
    const notify = vi.fn(async () => {});
    const { url } = await listen({ hook: { linearOps: ops, notify } });

    const response = await postHook(url, {
      cmd: 'linear',
      args: {
        op: 'update',
        issue: 'wet-198',
        assignee: 'none',
        project: 'none',
        addLabels: ['bug', 'urgent'],
        removeLabels: 'infra',
        description: '',
        cycle: 'none',
        due: 'none',
        estimate: 'none',
        parent: 'none',
      },
      channel: defaultChannel,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      cmd: 'linear',
      identifier: 'WET-198',
      url: 'https://linear.app/issue/WET-198',
      summary: ['assignee → none', 'project → none'],
      primary: '**WET-198**: assignee → none, project → none <https://linear.app/issue/WET-198>',
      echo: 'sent',
    });
    expect(ops.update).toHaveBeenCalledWith(
      { name: 'hook' },
      'WET-198',
      {
        assignee: null,
        project: null,
        addLabels: ['bug', 'urgent'],
        removeLabels: ['infra'],
        description: '',
        cycle: null,
        dueDate: null,
        estimate: null,
        parent: null,
      },
    );
    expect(notify).toHaveBeenCalledWith(defaultChannel, expect.stringContaining('**WET-198**'));

    await jsonError(
      await postHook(url, { cmd: 'linear', args: { op: 'update', issue: 'WET-198', priority: 'maximum' } }),
      400,
      'priority must be none, urgent, high, medium, low, or 0-4',
    );
    await jsonError(
      await postHook(url, { cmd: 'linear', args: { op: 'update', issue: 'WET-198', addLabels: [] } }),
      400,
      'nothing to change',
    );
    await jsonError(
      await postHook(url, { cmd: 'linear', args: { op: 'view', issue: 'WET-198', unexpected: true } }),
      400,
      'unknown linear argument: unexpected',
    );
    await jsonError(await postHook(url, { cmd: 'linear', args: { op: 'remove' } }), 400, 'unknown linear op');
  });

  it('folds Linear comment and managed operations under cmd: issue', async () => {
    const ops = {
      comment: vi.fn(async () => ({ url: 'https://linear.app/comment/folded' })),
      update: vi.fn(async () => ({
        identifier: 'WET-198',
        url: 'https://linear.app/issue/WET-198',
        summary: ['state → In Review'],
      })),
    } as unknown as LinearOps;
    const { url } = await listen({ hook: { linearOps: ops } });

    const commentRes = await postHook(url, {
      cmd: 'issue',
      args: { op: 'comment', issue: 'wet-198', text: 'Folded comment' },
    });
    expect(commentRes.status).toBe(200);
    expect(await commentRes.json()).toEqual({
      ok: true,
      cmd: 'issue',
      url: 'https://linear.app/comment/folded',
    });
    expect(ops.comment).toHaveBeenCalledWith({ name: 'hook' }, 'WET-198', 'Folded comment');

    const updateRes = await postHook(url, {
      cmd: 'issue',
      args: { op: 'update', issue: 'WET-198', status: 'In Review' },
    });
    expect(updateRes.status).toBe(200);
    expect(await updateRes.json()).toMatchObject({
      ok: true,
      cmd: 'issue',
      identifier: 'WET-198',
      summary: ['state → In Review'],
    });
    expect(ops.update).toHaveBeenCalledWith({ name: 'hook' }, 'WET-198', { state: 'In Review' });
  });

  it('returns 503 when command dependencies or the Linear team are missing', async () => {
    const { url } = await listen();
    const unavailable = [
      [{ cmd: 'research', args: { subject: 'paper' } }, 'research'],
      [{ cmd: 'issue', args: { title: 'title' } }, 'issue'],
      [{ cmd: 'comment', args: { issue: 'WET-1', text: 'comment' } }, 'comment'],
      [{ cmd: 'build', args: { repo: 'org/repo', task: 'task' } }, 'build'],
      [{ cmd: 'image', args: { prompt: 'blue bird' } }, 'image'],
      [{ cmd: 'video', args: { prompt: 'blue bird' } }, 'video'],
    ] as const;
    for (const [body, cmd] of unavailable) {
      await jsonError(await postHook(url, body), 503, `${cmd} unavailable`);
    }

    const noTeam = parseFleet({
      bots: [{ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }],
      defaults: { specbases: [] },
    });
    const teamMissing = await listen({ fleet: noTeam, hook: { linear: makeLinear() } });
    await jsonError(
      await postHook(teamMissing.url, { cmd: 'issue', args: { title: 'title' } }),
      503,
      'issue unavailable',
    );
  });

  it('maps tool failures to 502 without returning upstream details', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const image = vi.fn(async () => {
      throw new Error('private provider failure');
    });
    const { url } = await listen({ hook: { image, taste: new TasteService({ dbPath: ':memory:' }) } });
    await jsonError(await postHook(url, { cmd: 'image', args: { prompt: 'blue bird' } }), 502, 'image failed');
    expect(log).toHaveBeenCalledWith('http /hook image failed:', 'private provider failure');
  });

  it('maps build results and uses the default GitHub events channel', async () => {
    const request = { repo: 'org/repo', task: 'build task', username: 'hook', channelId: defaultChannel, envelope: {} as Envelope };
    const start = vi.fn(async (_input: BuildRequest, _acknowledge: () => Promise<unknown>) => ({ status: 'started' }) as BuildStartResult);
    const canNotify = vi.fn(async () => true);
    const notify = vi.fn(async () => {});
    const { url } = await listen({ hook: { builds: { start }, canNotify, notify } });
    const response = await postHook(url, { cmd: 'build', args: { repo: request.repo, task: request.task } });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ ok: true, cmd: 'build', status: 'started', channel: defaultChannel });
    expect(start).toHaveBeenCalledOnce();
    expect(start.mock.calls[0]![0]).toMatchObject({
      repo: request.repo,
      task: request.task,
      username: 'hook',
      channelId: defaultChannel,
      envelope: { id: expect.stringMatching(/^hook:build:/), bot: 'disco', guildId: null, userId: 'hook', userName: 'hook' },
    });
    expect(notify).not.toHaveBeenCalled();
    expect(canNotify).toHaveBeenCalledWith(defaultChannel);
  });

  it('rejects builds when the channel cannot be reached', async () => {
    for (const canNotify of [null, vi.fn(async () => false)]) {
      const start = vi.fn(async () => ({ status: 'started' }) as BuildStartResult);
      const { url } = await listen({ hook: { builds: { start }, canNotify } });
      await jsonError(
        await postHook(url, { cmd: 'build', args: { repo: 'org/repo', task: 'task' } }),
        400,
        'channel not reachable',
      );
      expect(start).not.toHaveBeenCalled();
    }
  });

  it('requires a channel for builds when no default is configured', async () => {
    const noChannel = parseFleet({
      bots: [{ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }],
      defaults: { specbases: [] },
    });
    const start = vi.fn(async () => ({ status: 'started' }) as BuildStartResult);
    const { url } = await listen({ fleet: noChannel, hook: { builds: { start } } });
    await jsonError(
      await postHook(url, { cmd: 'build', args: { repo: 'org/repo', task: 'task' } }),
      400,
      'channel is required for build',
    );
    expect(start).not.toHaveBeenCalled();
  });

  it('maps build busy, unconfigured, and disallowed results', async () => {
    const resultCases: { result: BuildStartResult; status: number; body: Record<string, unknown> }[] = [
      { result: { status: 'busy' }, status: 409, body: { error: 'busy' } },
      { result: { status: 'unconfigured' }, status: 503, body: { error: 'build unavailable' } },
      {
        result: { status: 'disallowed', allowed: ['org/other'] },
        status: 400,
        body: { error: 'repository not allowed', allowed: ['org/other'] },
      },
    ];
    for (const { result, status, body } of resultCases) {
      const start = vi.fn(async () => result);
      const { url } = await listen({ hook: { builds: { start } } });
      const response = await postHook(url, { cmd: 'build', args: { repo: 'org/repo', task: 'task' } });
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual(body);
    }
  });

  it('starts recurse with validated arguments and opens a thread for the spec', async () => {
    const start = vi.fn(async (_request: RecurseRequest, openThread: RecurseThreadOpener) => {
      await openThread('recurse-skills', '**/recurse:** skills', '# Spec', {
        costUsd: 0,
        steps: 1,
        fellBack: false,
      });
      return { status: 'started' } as const;
    });
    const preflight = vi.fn(() => null);
    const send = vi.fn(async () => {});
    const openRecurseThread = vi.fn(async () => ({ channelId: 'thread-1', send }));
    const { url } = await listen({
      hook: { recurse: { start, preflight }, openRecurseThread },
    });
    const response = await postHook(url, {
      cmd: 'recurse',
      args: { feature: 'skills', source: 'antigravity', repo: 'org/repo' },
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ ok: true, cmd: 'recurse', status: 'started' });
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        feature: 'skills',
        source: 'antigravity',
        repo: 'org/repo',
        username: 'hook',
      }),
      expect.any(Function),
    );
    expect(openRecurseThread).toHaveBeenCalledWith(defaultChannel, 'recurse-skills', '**/recurse:** skills', '# Spec');
    expect(start).toHaveBeenCalledOnce();
  });

  it('rejects unsupported recurse sources', async () => {
    const start = vi.fn();
    const { url } = await listen({
      hook: { recurse: { start, preflight: vi.fn(() => null) }, openRecurseThread: vi.fn() },
    });
    await jsonError(
      await postHook(url, { cmd: 'recurse', args: { feature: 'skills', source: 'other' } }),
      400,
      'source must be antigravity, prime-intellect, or agora',
    );
    expect(start).not.toHaveBeenCalled();
  });

  it('passes Agora through to recurse', async () => {
    const start = vi.fn(async () => ({ status: 'started' }) as const);
    const { url } = await listen({
      hook: { recurse: { start, preflight: vi.fn(() => null) }, openRecurseThread: vi.fn() },
    });
    const response = await postHook(url, { cmd: 'recurse', args: { feature: 'skills', source: 'agora' } });
    expect(response.status).toBe(202);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ source: 'agora' }), expect.any(Function));
  });

  it('returns every option, posts them to the channel and takes one pick', async () => {
    const make = (label: string) => ({ label, prompt: `${label} prompt`, bytes: Buffer.from(label), contentType: 'image/webp' });
    const image = vi.fn(async (input: ImageInput): Promise<ImageResult> => ({
      style: input.style ?? 'photoreal',
      model: 'recraft/test',
      options: [make('near'), make('far')],
    }));
    const postOptions = vi.fn(async () => {});
    const taste = new TasteService({ dbPath: ':memory:', config: { maxDailyRenders: 4 } });
    const open = vi.spyOn(taste, 'open');
    const optionScope = async () => ({ guildId: 'g', persist: false });
    const { url } = await listen({ hook: { image, taste, optionScope, postOptions, canNotify: async () => true } });

    const response = await postHook(url, {
      cmd: 'image',
      args: { prompt: 'blue bird', style: 'anime' },
      channel: defaultChannel,
    });
    expect(response.status).toBe(200);
    const json = (await response.json()) as { set: string; options: unknown[] };
    expect(json).toMatchObject({ prompt: 'near prompt', style: 'anime', echo: 'sent' });
    expect(json.options[1]).toEqual({
      option: 2,
      label: 'far',
      prompt: 'far prompt',
      mime: 'image/webp',
      base64: Buffer.from('far').toString('base64'),
    });
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ guildId: 'g', persist: false }));
    expect(postOptions).toHaveBeenCalledWith(defaultChannel, expect.objectContaining({ id: json.set }), expect.any(Array));

    const choose = (option: string) => postHook(url, { cmd: 'choose', args: { set: json.set, option } });
    expect((await choose('3')).status).toBe(400);
    expect(await (await choose('2')).json()).toMatchObject({ option: 2, prompt: 'far prompt' });
    expect((await choose('1')).status).toBe(409);
    expect((await postHook(url, { cmd: 'image', args: { prompt: 'again' } })).status).toBe(429);
  });

  it('keeps the first clip in the old video fields and octet-stream output', async () => {
    const bytes = Buffer.from('video bytes');
    const video = vi.fn(async (_input: VideoInput): Promise<VideoOptionsResult> => ({
      style: 'anime',
      model: 'kling/video',
      duration: 7,
      options: [
        { label: 'one', prompt: 'first story', bytes },
        { label: 'two', prompt: 'second story', bytes: Buffer.from('other') },
      ],
    }));
    const { url } = await listen({ hook: { video, taste: new TasteService({ dbPath: ':memory:' }) } });

    const json = await postHook(url, { cmd: 'video', args: { prompt: 'flying fox', style: 'anime' } });
    expect(json.status).toBe(200);
    expect(await json.json()).toMatchObject({
      prompt: 'first story',
      model: 'kling/video',
      duration: 7,
      mime: 'video/mp4',
      base64: bytes.toString('base64'),
      options: [{ option: 1 }, { option: 2, prompt: 'second story' }],
    });
    const binary = await postHook(url, { cmd: 'video', args: { prompt: 'fox' } }, { accept: 'application/octet-stream' });
    expect(binary.headers.get('content-type')).toContain('video/mp4');
    expect(Buffer.from(await binary.arrayBuffer())).toEqual(bytes);
  });

  it('returns 409 for concurrent research requests', async () => {
    let release!: () => void;
    let markStarted!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const research = vi.fn(async () => {
      markStarted();
      await pending;
      return { text: 'done' };
    });
    const { url } = await listen({ hook: { research } });

    const first = postHook(url, { cmd: 'research', args: { subject: 'first' } });
    await started;
    await jsonError(await postHook(url, { cmd: 'research', args: { subject: 'second' } }), 409, 'busy');
    release();
    expect((await first).status).toBe(200);
    expect(research).toHaveBeenCalledOnce();
  });

  it('serves the CLI script from GET /cli', async () => {
    const { url } = await listen();
    const response = await fetch(`${url}/cli`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/x-shellscript');
    expect(await response.text()).toContain('#!/bin/sh');
  });
});

describe('rubric hook commands', () => {
  const result: RubricResult = {
    name: 'from-core',
    returns: 'RETURNS score [0,1] { ALIGNMENT #core }',
    target: { kind: 'text', label: 'x' },
    overall: 0.75,
    scores: [{ id: 'WET-189', title: 'Core work', score: 0.75, reason: 'Advances core work.', cites: 'core work' }],
    weakest: { id: 'WET-189', title: 'Core work', score: 0.75, reason: 'Advances core work.', cites: 'core work' },
    context: {
      url: 'https://example.com/page',
      title: 'Page title',
      pages: 1,
      markdown: '# Page title\n\nPage body',
      fileName: 'context-example.com-page-title.md',
    },
  };

  it('scores a named rubric and returns formatted markdown', async () => {
    const rubric = vi.fn(async () => result);
    const { url } = await listen({ hook: { rubric } });
    const response = await postHook(url, { cmd: 'rubric', args: { name: 'from-core', target: 'x' } });
    const body = (await response.json()) as Record<string, unknown>;
    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      cmd: 'rubric',
      name: 'from-core',
      score: 0.75,
      weakest: result.weakest,
      scores: result.scores,
      markdown: expect.stringContaining('### :from-core — 0.75'),
      context_md: result.context!.markdown,
    });
    expect(rubric).toHaveBeenCalledWith('from-core', 'x');
  });

  it('validates names, handles unknown rubrics, and reports a missing runner', async () => {
    const rubric = vi.fn(async () => null);
    const { url } = await listen({ hook: { rubric } });
    await jsonError(
      await postHook(url, { cmd: 'rubric', args: { name: 'From-Core', target: 'x' } }),
      400,
      'invalid rubric name',
    );
    await jsonError(
      await postHook(url, { cmd: 'rubric', args: { name: 'from-core', target: 'x' } }),
      404,
      'unknown rubric',
    );
    const unavailable = await listen();
    await jsonError(
      await postHook(unavailable.url, { cmd: 'rubric', args: { name: 'from-core', target: 'x' } }),
      503,
      'rubric unavailable',
    );
    expect(rubric).toHaveBeenCalledOnce();
  });

  it('lists rubric definitions', async () => {
    const definitions: RubricDef[] = [
      { name: 'from-core', returns: 'RETURNS score', criteria: ['WET-189', 'WET-190'] },
    ];
    const listRubrics = vi.fn(async () => definitions);
    const { url } = await listen({ hook: { listRubrics } });
    const response = await postHook(url, { cmd: 'rubrics' });
    expect(await response.json()).toMatchObject({ ok: true, cmd: 'rubrics', rubrics: definitions });
    expect(listRubrics).toHaveBeenCalledOnce();
  });
});

describe('analysis hook commands', () => {
  it('runs explain, check and confirm and echoes their primary outputs', async () => {
    const context = {
      url: 'https://example.com/page',
      title: 'Page title',
      pages: 1,
      markdown: '# Page title\n\nPage body',
      fileName: 'context-example.com-page-title.md',
    };
    const analyze: AnalyzeRunners = {
      explain: vi.fn(async (target) => ({ text: `explanation: ${target}`, context })),
      check: vi.fn(async (target) => ({ text: `check: ${target}` })),
      confirm: vi.fn(async (claim, options) => ({ text: `${options?.depth}: ${claim}` })),
    };
    const notify = vi.fn(async () => {});
    const { url } = await listen({ hook: { analyze, notify } });

    const explanation = await postHook(url, {
      cmd: 'explain',
      args: { target: 'GitHub PR' },
      channel: defaultChannel,
    });
    expect(explanation.status).toBe(200);
    expect(await explanation.json()).toEqual({
      ok: true,
      cmd: 'explain',
      output: 'explanation: GitHub PR',
      context_md: context.markdown,
      echo: 'sent',
    });

    const checked = await postHook(url, { cmd: 'check', args: { target: 'README' } });
    expect(checked.status).toBe(200);
    expect(await checked.json()).toEqual({ ok: true, cmd: 'check', output: 'check: README' });

    const confirmed = await postHook(url, {
      cmd: 'confirm',
      args: { claim: 'A claim', depth: 'deep' },
      channel: defaultChannel,
    });
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toEqual({
      ok: true,
      cmd: 'confirm',
      output: 'deep: A claim',
      echo: 'sent',
    });
    expect(analyze.explain).toHaveBeenCalledWith('GitHub PR');
    expect(analyze.check).toHaveBeenCalledWith('README');
    expect(analyze.confirm).toHaveBeenCalledWith('A claim', { depth: 'deep' });
    expect(notify).toHaveBeenNthCalledWith(1, defaultChannel, 'explanation: GitHub PR');
    expect(notify).toHaveBeenNthCalledWith(2, defaultChannel, 'deep: A claim');

    const quick = await postHook(url, { cmd: 'confirm', args: { claim: 'Quick claim' } });
    expect(quick.status).toBe(200);
    expect(await quick.json()).toEqual({ ok: true, cmd: 'confirm', output: 'quick: Quick claim' });
    expect(analyze.confirm).toHaveBeenCalledWith('Quick claim', { depth: 'quick' });
  });

  it.each([
    [{ cmd: 'explain', args: { target: ' ' } }],
    [{ cmd: 'check', args: { target: 'x'.repeat(2001) } }],
    [{ cmd: 'confirm', args: { claim: '' } }],
    [{ cmd: 'confirm', args: { claim: 'claim', depth: 'medium' } }],
  ])('rejects invalid analysis arguments with 400', async (body) => {
    const { url } = await listen({ hook: { analyze: { explain: vi.fn(), check: vi.fn(), confirm: vi.fn() } } });
    const response = await postHook(url, body);
    expect(response.status).toBe(400);
  });

  it('returns generic failures without upstream text and 503 when unconfigured', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const analyze: AnalyzeRunners = {
      explain: vi.fn(async () => {
        throw new Error('private upstream failure');
      }),
      check: vi.fn(async () => ({ text: 'checked' })),
      confirm: vi.fn(async () => ({ text: 'confirmed' })),
    };
    const configured = await listen({ hook: { analyze } });
    const failed = await postHook(configured.url, { cmd: 'explain', args: { target: 'x' } });
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: 'explain failed' });
    expect(log).toHaveBeenCalledWith('http /hook explain failed:', 'private upstream failure');

    const unconfigured = await listen();
    const unavailable = await postHook(unconfigured.url, { cmd: 'check', args: { target: 'x' } });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: 'check unavailable' });
  });

  it('returns 409 for concurrent confirm requests', async () => {
    let release!: () => void;
    let markStarted!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const analyze: AnalyzeRunners = {
      explain: vi.fn(async () => ({ text: 'explained' })),
      check: vi.fn(async () => ({ text: 'checked' })),
      confirm: vi.fn(async () => {
        markStarted();
        await pending;
        return { text: 'confirmed' };
      }),
    };
    const { url } = await listen({ hook: { analyze } });
    const first = postHook(url, { cmd: 'confirm', args: { claim: 'first' } });
    await started;
    const second = await postHook(url, { cmd: 'confirm', args: { claim: 'second' } });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: 'busy' });
    release();
    expect((await first).status).toBe(200);
    expect(analyze.confirm).toHaveBeenCalledOnce();
  });

  it('supports read-write emote operations via /hook', async () => {
    const emote = {
      listGuildEmojis: vi.fn(async () => [
        {
          id: '123456789012345678',
          name: 'wetware',
          animated: false,
          format: '<:wetware:123456789012345678>',
          url: 'https://cdn.discordapp.com/emojis/123456789012345678.webp',
          available: true,
          managed: false,
        },
      ]),
      createGuildEmoji: vi.fn(async () => ({
        id: '999999999999999999',
        name: 'disco_ball',
        animated: false,
        format: '<:disco_ball:999999999999999999>',
        url: 'https://cdn.discordapp.com/emojis/999999999999999999.webp',
        available: true,
        managed: false,
      })),
      renameGuildEmoji: vi.fn(async () => ({
        id: '999999999999999999',
        name: 'disco_v2',
        animated: false,
        format: '<:disco_v2:999999999999999999>',
        url: 'https://cdn.discordapp.com/emojis/999999999999999999.webp',
        available: true,
        managed: false,
      })),
      deleteGuildEmoji: vi.fn(async () => ({
        id: '999999999999999999',
        name: 'disco_v2',
        animated: false,
        format: '<:disco_v2:999999999999999999>',
        url: 'https://cdn.discordapp.com/emojis/999999999999999999.webp',
        available: true,
        managed: false,
      })),
      getMessageReactions: vi.fn(async () => [
        { emoji: '🪩', id: null, name: '🪩', animated: false, count: 1, me: true, users: ['disco'] },
      ]),
      reactToMessage: vi.fn(async () => ({ emoji: '🪩', messageId: '333333333333333333' })),
      unreactFromMessage: vi.fn(async () => ({ emoji: '🪩', messageId: '333333333333333333' })),
    };
    const { url } = await listen({ hook: { emote } });

    const listRes = await postHook(url, { cmd: 'emote', args: { op: 'list', guild: '222222222222222222' } });
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toMatchObject({ ok: true, cmd: 'emote', emojis: [{ name: 'wetware' }] });

    const createRes = await postHook(url, {
      cmd: 'emote',
      args: { op: 'create', guild: '222222222222222222', name: 'disco_ball', url: 'https://example.com/disco.png' },
    });
    expect(createRes.status).toBe(200);
    expect(emote.createGuildEmoji).toHaveBeenCalledWith('222222222222222222', {
      name: 'disco_ball',
      image: 'https://example.com/disco.png',
      reason: 'Created via /hook emote',
    });

    const reactRes = await postHook(url, {
      cmd: 'emote',
      channel: defaultChannel,
      args: { op: 'react', emoji: '🪩', message: '333333333333333333' },
    });
    expect(reactRes.status).toBe(200);
    expect(emote.reactToMessage).toHaveBeenCalledWith(defaultChannel, '333333333333333333', '🪩');

    const unreactRes = await postHook(url, {
      cmd: 'emote',
      channel: defaultChannel,
      args: { op: 'unreact', emoji: '🪩', message: '333333333333333333' },
    });
    expect(unreactRes.status).toBe(200);
    expect(emote.unreactFromMessage).toHaveBeenCalledWith(defaultChannel, '333333333333333333', '🪩', undefined);

    const reactionsRes = await postHook(url, {
      cmd: 'emote',
      channel: defaultChannel,
      args: { op: 'reactions', message: '333333333333333333' },
    });
    expect(reactionsRes.status).toBe(200);
    expect(await reactionsRes.json()).toMatchObject({ ok: true, cmd: 'emote', reactions: [{ emoji: '🪩', count: 1 }] });
  });
});

import { describe, expect, it, vi } from 'vitest';
import type { Envelope } from '../src/envelope.js';
import {
  MAX_IMPROVE_DIRECTIVES,
  executeImproveDirectives,
  formatImproveTurnContext,
  parseImproveDirectives,
} from '../src/tools/improve-directives.js';
import type { ImproveService, ImproveThreadOpener } from '../src/tools/improve.js';

const envelope: Envelope = {
  id: 'chat:1',
  bot: 'disco',
  guildId: '123',
  channelId: '123456789012345678',
  parentChannelId: '123456789012345678',
  threadId: null,
  userId: '42',
  userName: 'alice',
  text: 'improve',
  attachments: [],
  hops: 0,
};

describe('formatImproveTurnContext', () => {
  it('documents chat operations and the guarded apply path', () => {
    const context = formatImproveTurnContext({
      defaultRepo: 'wetwarehq/disco-',
      repos: ['wetwarehq/disco-', 'wetwarehq/other'],
    });
    expect(context).toContain('# Improve (recursive self-improvement)');
    expect(context).toContain('```improve');
    expect(context).toContain('Configured repositories: wetwarehq/disco-, wetwarehq/other.');
    expect(context).toContain('existing preflight/build flow');
    expect(context).toContain('"op":"apply"');
    expect(context).toContain('"op":"status"');
  });
});

describe('parseImproveDirectives', () => {
  it('normalizes run, apply, introspect, status, and loss operations and strips blocks', () => {
    const parsed = parseImproveDirectives([
      'I will inspect this first.',
      '```improve',
      JSON.stringify({
        ops: [
          { op: 'introspect', repo: 'https://github.com/wetwarehq/disco-', goal: 'Find a safe improvement' },
          { op: 'apply', repo: 'wetwarehq/disco-', path: 'src', dialect: 'ts' },
          { op: 'run', mode: 'apply', repo: 'wetwarehq/other' },
          { op: 'status' },
          { op: 'loss', repo: 'wetwarehq/disco-' },
        ],
      }),
      '```',
      'Done.',
    ].join('\n'));
    expect(parsed.visible).toBe('I will inspect this first.\nDone.');
    expect(parsed.malformed).toBe(0);
    expect(parsed.directives).toEqual([
      { op: 'run', mode: 'introspect', repo: 'wetwarehq/disco-', goal: 'Find a safe improvement' },
      { op: 'run', mode: 'apply', repo: 'wetwarehq/disco-', pathPrefix: 'src', dialect: 'ts' },
      { op: 'run', mode: 'apply', repo: 'wetwarehq/other' },
    ]);
    expect(parsed.directives.length).toBe(MAX_IMPROVE_DIRECTIVES);
  });

  it('leaves ordinary text untouched and ignores improve fences inside outer code fences', () => {
    const input = [
      'No directive here.',
      '',
      '````markdown',
      '```improve',
      '{"op":"apply"}',
      '```',
      '````',
    ].join('\n');
    expect(parseImproveDirectives(input)).toEqual({ visible: input, directives: [], malformed: 0 });
  });

  it('counts malformed blocks and rejects invalid repos, modes, paths, and oversized goals', () => {
    const parsed = parseImproveDirectives([
      '```improve',
      '{"op":"unknown"}',
      '```',
      '```improve',
      '{"op":"run","mode":"deploy"}',
      '```',
      '```improve',
      '{"op":"apply","repo":"../../bad"}',
      '```',
      '```improve',
      JSON.stringify({ op: 'introspect', goal: 'x'.repeat(2001) }),
      '```',
      '```improve',
      '{bad json}',
      '```',
    ].join('\n'));
    expect(parsed.directives).toEqual([]);
    expect(parsed.malformed).toBe(5);
    expect(parsed.visible).toBe('');
  });

  it('does not parse an unterminated improve fence', () => {
    const input = '```improve\n{"op":"apply"}';
    expect(parseImproveDirectives(input)).toEqual({ visible: input, directives: [], malformed: 0 });
  });
});

describe('executeImproveDirectives', () => {
  it('includes the dialect-filtered MLIR for introspection with a dialect', async () => {
    const run = vi.fn(async () => ({ status: 'ok', mode: 'introspect', repo: 'wetwarehq/disco-', dahRoot: 'root', report: 'Report', mlir: 'func.func @a()', stats: {} as never, cycles: 0, taintFindings: 0 }) as const);
    const improve = { run } as unknown as Pick<ImproveService, 'run'>;
    const directives = parseImproveDirectives('```improve\n{"op":"introspect","goal":"g","dialect":"func"}\n```').directives;
    const [output] = await executeImproveDirectives(improve, directives, { envelope, username: 'alice', channelId: envelope.channelId });
    expect(output).toContain('`func` dialect:');
    expect(output).toContain('func.func @a()');
  });

  it('runs introspection and apply through ImproveService, passing the thread opener only for apply', async () => {
    const report = { status: 'ok', mode: 'introspect', repo: 'wetwarehq/disco-', dahRoot: 'root', report: 'Report', mlir: '', stats: {} as never, cycles: 0, taintFindings: 0 } as const;
    const run = vi.fn(async (request: { mode?: string }, _openThread?: ImproveThreadOpener) =>
      request.mode === 'apply' ? { status: 'started' as const } : report,
    );
    const improve = { run } as unknown as Pick<ImproveService, 'run'>;
    const openThread = vi.fn(async () => ({ channelId: envelope.channelId, send: vi.fn(async () => {}) }));
    const threadOpener = openThread as unknown as ImproveThreadOpener;
    const directives = parseImproveDirectives([
      '```improve',
      '{"ops":[{"op":"introspect","goal":"inspect"},{"op":"apply","goal":"implement"}]}',
      '```',
    ].join('\n')).directives;

    const outputs = await executeImproveDirectives(improve, directives, {
      envelope,
      username: 'alice',
      channelId: envelope.channelId,
      openThread: threadOpener,
    });

    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0]![0]).toMatchObject({
      mode: 'introspect',
      goal: 'inspect',
      username: 'alice',
      envelope,
    });
    expect(run.mock.calls[0]![1]).toBeUndefined();
    expect(run.mock.calls[1]![0]).toMatchObject({ mode: 'apply', goal: 'implement' });
    expect(run.mock.calls[1]![1]).toBe(threadOpener);
    expect(outputs).toEqual([
      'Report\n\nLattice: `root`; cycles: 0; taint findings: 0.',
      'Improve apply started.',
    ]);
  });

  it('returns background status and loss and handles missing RSI status', async () => {
    const status = {
      enabled: true,
      autoApply: true,
      phase: 'growing',
      velocity: { phase: 'growing', rootChanges: 2, window: 6 },
      lastSnapshot: { repo: 'wetwarehq/disco-', loss: 0.125 },
      abstraction: { generation: 1, symbolScopedFiles: ['src/index.ts'] },
      lastAction: null,
      actionsToday: 0,
      decision: 'apply',
    } as const;
    const rsi = { status: vi.fn(() => status) } as never;
    const improve = { run: vi.fn() } as unknown as Pick<ImproveService, 'run'>;
    const directives = parseImproveDirectives(
      '```improve\n{"ops":[{"op":"status","repo":"wetwarehq/disco-"},{"op":"loss"}]}\n```',
    ).directives;
    const outputs = await executeImproveDirectives(improve, directives, {
      envelope,
      username: 'alice',
      channelId: envelope.channelId,
      rsi,
    });
    expect(outputs).toEqual([
      `Background RSI status: ${JSON.stringify(status)}`,
      `Background RSI loss: ${JSON.stringify({ repo: 'wetwarehq/disco-', loss: 0.125, abstraction: status.abstraction })}`,
    ]);
    expect(improve.run).not.toHaveBeenCalled();

    await expect(
      executeImproveDirectives(improve, [{ op: 'status' }], {
        envelope,
        username: 'alice',
        channelId: envelope.channelId,
      }),
    ).resolves.toEqual(['Background RSI status is unavailable.']);
  });

  it('formats service errors and logs failure details', async () => {
    const log = vi.fn();
    const improve = {
      run: vi.fn(async () => {
        throw new Error('snapshot failed');
      }),
    } as unknown as Pick<ImproveService, 'run'>;
    const outputs = await executeImproveDirectives(improve, [{ op: 'run', mode: 'introspect' }], {
      envelope,
      username: 'alice',
      channelId: envelope.channelId,
      log,
    });
    expect(outputs).toEqual(['Improve error: snapshot failed']);
    expect(log).toHaveBeenCalledWith('improve directive failed', { op: 'run', error: 'snapshot failed' });
  });
});

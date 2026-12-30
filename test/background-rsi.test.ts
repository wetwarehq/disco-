import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BackgroundRsiService, type BackgroundRsiConfig, type BackgroundRsiDeps } from '../src/tools/background-rsi.js';
import type { ImproveService, ImproveSnapshot } from '../src/tools/improve.js';
import type { RecurseService } from '../src/tools/recurse.js';
import { GitHubReader } from '../src/context/github.js';

type ImprovePreflight = ReturnType<ImproveService['preflight']>;

function snapshot(root: string, loss = 0, cegarStatus: ImproveSnapshot['cegarStatus'] = 'converged'): ImproveSnapshot {
  return {
    repo: 'owner/repo',
    cegarStatus,
    fixpointConverged: true,
    sourceRoot: root,
    dahRoot: `${root}dah`,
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
    cycles: 0,
    coarseFindings: 1,
    real: 0,
    spurious: loss > 0 ? 1 : 0,
    loss: {
      falsePositiveRate: loss,
      coarseness: 0,
      loss,
      verified: loss > 0 ? 1 : 0,
      real: 0,
      spurious: loss > 0 ? 1 : 0,
    },
    abstraction: { generation: 0, symbolScopedFiles: [] },
    implications: [],
    traceRoot: 'f'.repeat(64),
    goal: 'Audit the lattice without changing behavior.',
  };
}

async function makeService(
  roots: string[],
  overrides: {
    config?: BackgroundRsiConfig;
    preflight?: () => ImprovePreflight;
    snapshotFn?: (index: number) => Promise<ImproveSnapshot> | ImproveSnapshot;
    runResult?: Awaited<ReturnType<ImproveService['run']>>;
    runError?: Error;
    recurseResult?: Awaited<ReturnType<RecurseService['start']>>;
    recurseError?: Error;
    now?: () => number;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'disco-background-rsi-'));
  let index = 0;
  const snapshotFn = overrides.snapshotFn ?? ((i: number) => snapshot(roots[Math.min(i, roots.length - 1)] ?? 'root'));
  const improve = {
    resolveRepo: () => 'owner/repo',
    preflight: vi.fn((): ImprovePreflight => overrides.preflight?.() ?? null),
    snapshot: vi.fn(async () => snapshotFn(index++)),
    run: vi.fn(async (_request: Parameters<ImproveService['run']>[0]) => {
      if (overrides.runError) throw overrides.runError;
      return overrides.runResult ?? { status: 'started' as const };
    }),
  };
  const recurse = {
    preflight: vi.fn(() => null),
    start: vi.fn(async (_request: Parameters<RecurseService['start']>[0]) => {
      if (overrides.recurseError) throw overrides.recurseError;
      return overrides.recurseResult ?? { status: 'started' as const };
    }),
  };
  const deps: BackgroundRsiDeps = {
    improve,
    recurse,
    openImproveThread: async (_channel, _name, _header, _spec, _mlir) => ({ channelId: 'thread', send: async () => {} }),
    openRecurseThread: async (_channel, _name, _header, _spec) => ({ channelId: 'thread', send: async () => {} }),
    channelId: '123456789012345678',
    botName: 'disco',
    dbPath: join(dir, 'rsi.db'),
    ...(overrides.now ? { now: overrides.now } : {}),
    config: { repos: ['owner/repo'], ...overrides.config },
    log: vi.fn(),
  };
  const service = new BackgroundRsiService(deps);
  return {
    dir,
    service,
    improve,
    recurse,
    deps,
    close: async () => {
      service.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe('BackgroundRsiService', () => {
  it('records opened PR outcomes once and blocks new actions after a revert', async () => {
    const fixture = await makeService(['a', 'b', 'c', 'd', 'e'], { config: { cooldownMinutes: 0, maxPrsPerDay: 10 } });
    const prUrl = 'https://github.com/owner/repo/pull/123';
    fixture.improve.run.mockImplementationOnce(async (request) => {
      request.onPrOpened?.(prUrl);
      return { status: 'started' };
    });
    const check = vi.fn<NonNullable<BackgroundRsiDeps['checkPrOutcome']>>()
      .mockRejectedValueOnce(new Error('temporary API failure'))
      .mockResolvedValue('reverted');
    fixture.deps.checkPrOutcome = check;
    try {
      await fixture.service.tick();
      await fixture.service.tick();
      await fixture.service.tick();
      expect(fixture.service.recentOutcomeScore('owner/repo').total).toBe(0);
      await fixture.service.tick();
      await fixture.service.tick();
      expect(check.mock.calls).toEqual([[prUrl], [prUrl]]);
      expect(fixture.improve.run).toHaveBeenCalledTimes(2);
      expect(fixture.service.recentOutcomeScore('owner/repo')).toMatchObject({ total: 1, reverted: 1, score: -2 });
      expect(fixture.service.status().decision).toBe('blocked');
    } finally {
      await fixture.close();
    }
  });

  it('resumes autonomous actions when a previously failing PR no longer fails CI', async () => {
    const fixture = await makeService(['a', 'b', 'c', 'd', 'e', 'f', 'g'], {
      config: { cooldownMinutes: 0, maxPrsPerDay: 10 },
    });
    const repo = 'owner/repo';
    const recovered = `https://github.com/${repo}/pull/1`;
    const failing = `https://github.com/${repo}/pull/2`;
    fixture.improve.run
      .mockImplementationOnce(async (request) => {
        request.onPrOpened?.(recovered);
        return { status: 'started' };
      })
      .mockImplementationOnce(async (request) => {
        request.onPrOpened?.(failing);
        return { status: 'started' };
      });
    let ci: 'failing' | 'unavailable' | 'passing' = 'failing';
    fixture.deps.checkPrOutcome = async (prUrl) => {
      if (prUrl === recovered) {
        if (ci === 'unavailable') throw new Error('GitHub unavailable');
        if (ci === 'passing') return null;
      }
      return 'ci_failed';
    };
    try {
      for (let i = 0; i < 5; i += 1) await fixture.service.tick();
      fixture.service.recordOutcome({ repo, prUrl: recovered, status: 'ci_failed', goal: 'Repeated CI failure' });
      expect(fixture.service.recentOutcomeScore(repo)).toMatchObject({ ciFailed: 2, score: -2 });
      expect(fixture.service.status().decision).toBe('blocked');
      ci = 'unavailable';
      await fixture.service.tick();
      expect(fixture.service.recentOutcomeScore(repo)).toMatchObject({ ciFailed: 2, score: -2 });
      ci = 'passing';
      await fixture.service.tick();
      expect(fixture.service.recentOutcomeScore(repo)).toMatchObject({ ciFailed: 1, score: -1 });
      expect(fixture.service.status().decision).toBe('apply');
      expect(fixture.improve.run).toHaveBeenCalledTimes(3);
    } finally {
      await fixture.close();
    }
  });

  it('polls older open and merged PRs despite newer terminal outcomes', async () => {
    let now = 0;
    const fixture = await makeService(Array.from({ length: 15 }, (_, i) => `root-${i}`), {
      config: { cooldownMinutes: 0, maxPrsPerDay: 20 },
      now: () => ++now,
    });
    const repo = 'owner/repo';
    const prUrl = (number: number) => `https://github.com/${repo}/pull/${number}`;
    let opened = 0;
    fixture.improve.run.mockImplementation(async (request) => {
      request.onPrOpened?.(prUrl(++opened));
      return { status: 'started' };
    });
    try {
      for (let i = 0; i < 14; i += 1) await fixture.service.tick();
      expect(opened).toBe(12);
      fixture.service.recordOutcome({ repo, prUrl: prUrl(2), status: 'merged', goal: 'Audit' });
      for (let number = 3; number <= 12; number += 1) {
        fixture.service.recordOutcome({
          repo, prUrl: prUrl(number), status: number % 2 === 0 ? 'closed' : 'reverted', goal: 'Audit',
        });
      }
      const check = vi.fn<NonNullable<BackgroundRsiDeps['checkPrOutcome']>>()
        .mockResolvedValueOnce('merged')
        .mockResolvedValueOnce(null);
      fixture.deps.checkPrOutcome = check;
      await fixture.service.tick();
      expect(check.mock.calls).toEqual([[prUrl(2)], [prUrl(1)]]);
    } finally {
      await fixture.close();
    }
  });

  it('reads GitHub CI failures and canonical reverts', async () => {
    const sha = 'a'.repeat(40);
    const fetchFn = vi.fn<typeof fetch>(async (url) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/pulls/1')) return Response.json({ state: 'open', head: { sha } });
      if (path.endsWith('/pulls/2')) return Response.json({ merged: true, merge_commit_sha: sha });
      if (path.endsWith('/pulls/3')) return Response.json({ state: 'closed' });
      if (path.endsWith('/status')) return Response.json({ state: 'pending' });
      if (path.endsWith('/check-runs')) return Response.json({ check_runs: [{ conclusion: 'failure' }] });
      if (path === '/search/commits') return Response.json({ items: [{ commit: { message: `Revert change\n\nThis reverts commit ${sha}.` } }] });
      throw new Error(`unexpected request ${path}`);
    });
    const reader = new GitHubReader('test-token', fetchFn);
    const url = 'https://github.com/owner/repo/pull/';
    await expect(reader.checkPrOutcome(`${url}1`)).resolves.toBe('ci_failed');
    await expect(reader.checkPrOutcome(`${url}2`)).resolves.toBe('reverted');
    await expect(reader.checkPrOutcome(`${url}3`)).resolves.toBe('closed');
    await expect(reader.checkPrOutcome('https://example.com/owner/repo/pull/3')).resolves.toBeNull();
  });

  it.each([
    [', reversing changes made to the parent.', 'reverted'],
    ['0.', 'merged'],
  ])('matches a merge revert only at the SHA boundary: %s', async (suffix, expected) => {
    const sha = 'a'.repeat(40);
    const reader = new GitHubReader('test-token', async (url) => {
      if (new URL(String(url)).pathname === '/search/commits') {
        return Response.json({ items: [{ commit: { message: `Revert change\n\nThis reverts commit ${sha}${suffix}` } }] });
      }
      return Response.json({ merged: true, merge_commit_sha: sha });
    });
    await expect(reader.checkPrOutcome('https://github.com/owner/repo/pull/2')).resolves.toBe(expected);
  });

  it.each([
    ['apply', ['a', 'b'], true, true],
    ['recurse', ['a', 'a'], false, false],
  ] as const)('blocks %s on incomplete source evidence', async (_kind, roots, truncated, fixpointConverged) => {
    const fixture = await makeService([...roots], {
      config: { stallTicks: 2, allowIncomplete: false },
      snapshotFn: (index) => {
        const result = snapshot(roots[index]!);
        return index === 0 ? result : { ...result, fixpointConverged, stats: { ...result.stats, truncated } };
      },
    });
    try {
      await fixture.service.tick();
      await fixture.service.tick();
      expect(fixture.improve.run).not.toHaveBeenCalled();
      expect(fixture.recurse.start).not.toHaveBeenCalled();
      expect(fixture.service.status().decision).toBe('blocked');
      expect(fixture.deps.log).toHaveBeenCalledWith(
        'background RSI lattice gate blocked action',
        expect.objectContaining({ completeness: 'truncated', reason: 'incomplete' }),
      );
    } finally {
      await fixture.close();
    }
  });

  it('allows incomplete source evidence by default', async () => {
    const fixture = await makeService(['a', 'b'], {
      config: { stallTicks: 2 },
      snapshotFn: (index) => {
        const result = snapshot(index === 0 ? 'a' : 'b');
        return index === 0 ? result : { ...result, fixpointConverged: false, stats: { ...result.stats, truncated: true } };
      },
    });
    try {
      await fixture.service.tick();
      await fixture.service.tick();
      expect(fixture.improve.run).toHaveBeenCalledTimes(1);
      expect(fixture.service.status().decision).toBe('apply');
    } finally {
      await fixture.close();
    }
  });
  it('tracks warming, growing, and stalling velocity phases', async () => {
    const fixture = await makeService(['a', 'b', 'b'], { config: { autoApply: false, stallTicks: 2 } });
    try {
      await fixture.service.tick();
      expect(fixture.service.status().velocity.phase).toBe('warming');
      await fixture.service.tick();
      expect(fixture.service.status().velocity.phase).toBe('growing');
      await fixture.service.tick();
      expect(fixture.service.status().velocity.phase).toBe('stalling');
    } finally {
      await fixture.close();
    }
  });

  it('clamps the recurring timer delay to Node’s maximum', async () => {
    vi.useFakeTimers();
    const fixture = await makeService(['a'], { config: { intervalMinutes: Number.MAX_SAFE_INTEGER } });
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    try {
      fixture.service.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 2_147_483_647);
    } finally {
      await fixture.service.stop();
      await fixture.close();
      setIntervalSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('applies on growing velocity and passes the background request flag', async () => {
    const fixture = await makeService(['a', 'b'], { config: { stallTicks: 2 } });
    try {
      await fixture.service.tick();
      await fixture.service.tick();
      expect(fixture.improve.run).toHaveBeenCalledOnce();
      expect(fixture.improve.run.mock.calls[0]?.[0]).toMatchObject({ mode: 'apply', background: true, username: 'disco' });
      expect(fixture.service.status().lastAction).toMatchObject({ kind: 'apply', status: 'started' });
    } finally {
      await fixture.close();
    }
  });

  it('recurses on stalling velocity', async () => {
    const fixture = await makeService(['a', 'a'], { config: { stallTicks: 2 } });
    try {
      await fixture.service.tick();
      await fixture.service.tick();
      expect(fixture.recurse.start).toHaveBeenCalledOnce();
      expect(fixture.recurse.start.mock.calls[0]?.[0]).toMatchObject({
        source: 'agora',
        feature: 'Audit the lattice without changing behavior.',
      });
      expect(fixture.service.status().lastAction?.kind).toBe('recurse');
    } finally {
      await fixture.close();
    }
  });

  it('keeps refining when CEGAR reaches its round limit and yields quietly when preflight is busy', async () => {
    const refining = await makeService(['a'], {
      config: { lossThreshold: 0.2 },
      snapshotFn: () => snapshot('a', 0, 'max-rounds'),
    });
    try {
      await refining.service.tick();
      expect(refining.service.status().decision).toBe('refining');
      expect(refining.improve.run).not.toHaveBeenCalled();
    } finally {
      await refining.close();
    }

    const busy = await makeService(['a'], { preflight: () => ({ status: 'busy' }) });
    try {
      await busy.service.tick();
      expect(busy.service.status().decision).toBe('busy');
      expect(busy.improve.run).not.toHaveBeenCalled();
    } finally {
      await busy.close();
    }
  });

  it('lets converged high-loss snapshots proceed and blocks unsound results', async () => {
    const converged = await makeService(['a', 'b'], {
      config: { stallTicks: 2, lossThreshold: 0.2 },
      snapshotFn: (index) => snapshot(index === 0 ? 'a' : 'b', 0.5, 'converged'),
    });
    try {
      await converged.service.tick();
      await converged.service.tick();
      expect(converged.improve.run).toHaveBeenCalledOnce();
      expect(converged.service.status().decision).toBe('apply');
      expect(converged.service.status().cegarStatus).toBe('converged');
      expect(converged.deps.log).toHaveBeenCalledTimes(2);
      expect(converged.deps.log).toHaveBeenCalledWith(
        'background RSI converged with irreducible abstraction loss',
        expect.objectContaining({ cegarStatus: 'converged', loss: 0.5 }),
      );
    } finally {
      await converged.close();
    }

    const blocked = await makeService(['a'], {
      snapshotFn: () => snapshot('a', 0, 'unsound'),
    });
    try {
      await blocked.service.tick();
      expect(blocked.service.status().decision).toBe('blocked');
      expect(blocked.service.status().cegarStatus).toBe('unsound');
      expect(blocked.improve.run).not.toHaveBeenCalled();
      expect(blocked.deps.log).toHaveBeenCalledWith(
        'background RSI CEGAR stopped without a sound admissible result',
        expect.objectContaining({ cegarStatus: 'unsound' }),
      );
    } finally {
      await blocked.close();
    }
  });

  it('blocks apply through cooldown, daily cap, and source-root deduplication', async () => {
    const cooldown = await makeService(['a', 'b', 'c'], {
      config: { stallTicks: 2, cooldownMinutes: 360 },
    });
    try {
      await cooldown.service.tick();
      await cooldown.service.tick();
      await cooldown.service.tick();
      expect(cooldown.improve.run).toHaveBeenCalledOnce();
      expect(cooldown.service.status().decision).toBe('observing');
    } finally {
      await cooldown.close();
    }

    const daily = await makeService(['a', 'b', 'c'], {
      config: { stallTicks: 2, cooldownMinutes: 0, maxPrsPerDay: 1 },
    });
    try {
      await daily.service.tick();
      await daily.service.tick();
      await daily.service.tick();
      expect(daily.improve.run).toHaveBeenCalledOnce();
      expect(daily.service.status().actionsToday).toBe(1);
    } finally {
      await daily.close();
    }

    const dedup = await makeService(['a', 'b', 'c', 'c'], {
      config: { stallTicks: 3, cooldownMinutes: 0, maxPrsPerDay: 5 },
    });
    try {
      await dedup.service.tick();
      await dedup.service.tick();
      await dedup.service.tick();
      await dedup.service.tick();
      expect(dedup.improve.run).toHaveBeenCalledOnce();
      expect(dedup.service.status().decision).toBe('observing');
    } finally {
      await dedup.close();
    }
  });

  it('observes when the channel is missing', async () => {
    const fixture = await makeService(['a', 'b'], { config: { stallTicks: 2 } });
    fixture.deps.channelId = undefined;
    try {
      await fixture.service.tick();
      await fixture.service.tick();
      expect(fixture.service.status().decision).toBe('observing');
      expect(fixture.improve.run).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });

  it('does not record a busy apply result', async () => {
    const fixture = await makeService(['a', 'b', 'c'], {
      config: { stallTicks: 2 },
      runResult: { status: 'busy' },
    });
    try {
      await fixture.service.tick();
      await fixture.service.tick();
      await fixture.service.tick();
      expect(fixture.improve.run).toHaveBeenCalledTimes(2);
      expect(fixture.service.status().decision).toBe('busy');
      expect(fixture.service.status().lastAction).toBeNull();
      expect(fixture.service.status().actionsToday).toBe(0);
    } finally {
      await fixture.close();
    }
  });

  it('records thrown action errors and lets the cooldown block the next retry', async () => {
    let now = 1_700_000_000_000;
    const fixture = await makeService(['a', 'b', 'c'], {
      config: { stallTicks: 2, cooldownMinutes: 360 },
      now: () => now,
      runError: new Error('x'.repeat(800)),
    });
    try {
      await fixture.service.tick();
      now += 60_000;
      await fixture.service.tick();
      expect(fixture.service.status().lastAction).toMatchObject({ kind: 'apply', status: 'error' });
      expect(fixture.service.status().lastAction?.detail).toHaveLength(500);
      now += 60_000;
      await fixture.service.tick();
      expect(fixture.improve.run).toHaveBeenCalledOnce();
      expect(fixture.service.status().decision).toBe('observing');
      expect(fixture.service.status().actionsToday).toBe(1);
      expect(fixture.deps.log).toHaveBeenCalledWith(
        'background RSI apply action failed',
        expect.objectContaining({ error: 'x'.repeat(500) }),
      );
    } finally {
      await fixture.close();
    }
  });

  it('does not record non-started recurse results', async () => {
    const fixture = await makeService(['a', 'a'], {
      config: { stallTicks: 2 },
      recurseResult: { status: 'busy' },
    });
    try {
      await fixture.service.tick();
      await fixture.service.tick();
      expect(fixture.recurse.start).toHaveBeenCalledOnce();
      expect(fixture.service.status().decision).toBe('busy');
      expect(fixture.service.status().lastAction).toBeNull();
    } finally {
      await fixture.close();
    }
  });

  it('shares one in-flight tick promise and snapshots only once', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fixture = await makeService(['a'], {
      snapshotFn: async () => {
        await gate;
        return snapshot('a');
      },
    });
    try {
      const first = fixture.service.tick();
      const second = fixture.service.tick();
      expect(second).toBe(first);
      expect(fixture.improve.snapshot).toHaveBeenCalledOnce();
      release();
      await Promise.all([first, second]);
    } finally {
      await fixture.close();
    }
  });

  it('stop waits for an in-flight tick and repo errors do not escape', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const pending = await makeService(['a'], {
      snapshotFn: async () => {
        await gate;
        return snapshot('a');
      },
    });
    try {
      const tick = pending.service.tick();
      let stopped = false;
      const stopping = pending.service.stop().then(() => { stopped = true; });
      await Promise.resolve();
      expect(stopped).toBe(false);
      release();
      await Promise.all([tick, stopping]);
      expect(stopped).toBe(true);
    } finally {
      await pending.close();
    }

    const failed = await makeService(['a'], {
      snapshotFn: () => { throw new Error('offline'); },
    });
    try {
      await expect(failed.service.tick()).resolves.toBeUndefined();
      expect(failed.service.status().decision).toBe('error');
      expect(failed.deps.log).toHaveBeenCalled();
    } finally {
      await failed.close();
    }
  });
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BackgroundRsiService, type BackgroundRsiConfig, type BackgroundRsiDeps } from '../src/tools/background-rsi.js';
import type { ImproveService, ImproveSnapshot } from '../src/tools/improve.js';
import type { RecurseService } from '../src/tools/recurse.js';

type ImprovePreflight = ReturnType<ImproveService['preflight']>;

function snapshot(root: string, loss = 0): ImproveSnapshot {
  return {
    repo: 'owner/repo',
    sourceRoot: root,
    dahRoot: `${root}dah`,
    stats: {
      files: 3,
      skippedFiles: 0,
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
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'disco-background-rsi-'));
  let index = 0;
  const snapshotFn = overrides.snapshotFn ?? ((i: number) => snapshot(roots[Math.min(i, roots.length - 1)] ?? 'root'));
  const improve = {
    resolveRepo: () => 'owner/repo',
    preflight: vi.fn((): ImprovePreflight => overrides.preflight?.() ?? null),
    snapshot: vi.fn(async () => snapshotFn(index++)),
    run: vi.fn(async (_request: Parameters<ImproveService['run']>[0]) => ({ status: 'started' as const })),
  };
  const recurse = {
    preflight: vi.fn(() => null),
    start: vi.fn(async (_request: Parameters<RecurseService['start']>[0]) => ({ status: 'started' as const })),
  };
  const deps: BackgroundRsiDeps = {
    improve,
    recurse,
    openImproveThread: async (_channel, _name, _header, _spec, _mlir) => ({ channelId: 'thread', send: async () => {} }),
    openRecurseThread: async (_channel, _name, _header, _spec) => ({ channelId: 'thread', send: async () => {} }),
    channelId: '123456789012345678',
    botName: 'disco',
    dbPath: join(dir, 'rsi.db'),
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

  it('chooses refining above the loss threshold and yields quietly when busy', async () => {
    const refining = await makeService(['a'], {
      config: { lossThreshold: 0.2 },
      snapshotFn: () => snapshot('a', 0.5),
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

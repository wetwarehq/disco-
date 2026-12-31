import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { delegate, handoff, laneOf, MAX_HOPS, type Envelope } from '../src/envelope.js';
import { Queue } from '../src/queue/queue.js';

const env = (id: string, over: Partial<Envelope> = {}): Envelope => ({
  id, bot: 'a', guildId: 'g', channelId: 'c1', parentChannelId: 'c1', threadId: null,
  userId: 'u', userName: 'u', text: 'hi', attachments: [], hops: 0, ...over,
});

function withFileQueue(test: (queue: Queue, db: DatabaseSync) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'disco-queue-'));
  const path = join(dir, 'queue.db');
  const queue = new Queue(path);
  const db = new DatabaseSync(path, { timeout: 5000 });
  try {
    test(queue, db);
  } finally {
    db.close();
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Queue', () => {
  it('dedupes redelivered messages', () => {
    const q = new Queue(':memory:');
    expect(q.enqueue(env('1'))).toBe(true);
    expect(q.enqueue(env('1'))).toBe(false);
  });

  it('counts running and delivering persistent and ephemeral jobs as active', () => {
    const q = new Queue(':memory:');
    q.enqueue(env('running'));
    q.enqueue(env('delivering', { channelId: 'c2' }));
    q.enqueue(env('ephemeral', { channelId: 'c3', ephemeral: true }));
    q.enqueue(env('queued', { channelId: 'c4' }));
    const running = q.claim(4)!;
    const delivering = q.claim(4)!;
    const ephemeral = q.claim(4)!;
    expect(q.active()).toBe(3);
    q.setResponse(delivering.rowid, 'answer');
    expect(q.active()).toBe(3);
    q.done(running.rowid);
    q.fail(ephemeral.rowid, 'failed');
    expect(q.active()).toBe(1);
    const queued = q.claim(4)!;
    expect(queued.envelope.id).toBe('queued');
    expect(q.active()).toBe(2);
    q.done(delivering.rowid);
    q.done(queued.rowid);
    expect(q.active()).toBe(0);
    q.close();
  });

  it('cancels queued jobs in a deleted thread without touching other or running jobs', () => {
    withFileQueue((q, db) => {
      const threadJob = (id: string, threadId: string, ephemeral = false): Envelope =>
        env(id, {
          channelId: threadId,
          parentChannelId: 'parent',
          threadId,
          ...(ephemeral ? { ephemeral: true } : {}),
        });

      q.enqueue(threadJob('running-a', 'thread-a'));
      const running = q.claim(5)!;
      q.enqueue(threadJob('queued-a', 'thread-a'));
      q.enqueue(threadJob('queued-b', 'thread-b'));
      const ephemeral = threadJob('ephemeral-a', 'thread-a', true);
      q.enqueue(ephemeral);

      expect(q.cancelThread('thread-a')).toBe(2);
      expect(
        db
          .prepare('SELECT id, state, error FROM jobs ORDER BY id')
          .all(),
      ).toEqual([
        { id: 'queued-a', state: 'failed', error: 'thread deleted' },
        { id: 'queued-b', state: 'queued', error: null },
        { id: 'running-a', state: 'running', error: null },
      ]);
      const otherThread = q.claim(5)!;
      expect(otherThread.envelope.id).toBe('queued-b');
      q.done(otherThread.rowid);
      q.done(running.rowid);
      expect(q.claim(5)).toBeNull();
    });
  });

  it('runs one job per lane and honours the fleet cap', () => {
    const q = new Queue(':memory:');
    q.enqueue(env('1'));
    q.enqueue(env('2'));
    q.enqueue(env('3', { channelId: 'c2' }));
    q.enqueue(env('4', { channelId: 'c3' }));
    const first = q.claim(2)!;
    expect(first.envelope.id).toBe('1');
    expect(q.claim(2)!.envelope.id).toBe('3');
    expect(q.claim(2)).toBeNull();
    q.done(first.rowid);
    expect(q.claim(2)!.envelope.id).toBe('2');
  });

  it('keeps automatic replies ordered within an explore thread', () => {
    const q = new Queue(':memory:');
    const threadMessage = (id: string): Envelope =>
      env(id, { channelId: 'thread-1', parentChannelId: 'channel-1', threadId: 'thread-1' });
    q.enqueue(threadMessage('first'));
    q.enqueue(threadMessage('second'));

    const first = q.claim(4)!;
    expect(first.envelope.id).toBe('first');
    expect(q.claim(4)).toBeNull();
    q.done(first.rowid);
    expect(q.claim(4)?.envelope.id).toBe('second');
    q.close();
  });

  it('cancels queued automatic explore turns but preserves running and mentioned jobs', () => {
    const q = new Queue(':memory:');
    const thread = {
      threadId: 'thread-1',
      bot: 'disco',
      guildId: 'guild-1',
      startedBy: 'user-1',
      lastActivity: Date.now(),
    };
    const threadMessage = (id: string, explore = true): Envelope =>
      env(id, {
        channelId: 'thread-1',
        parentChannelId: 'channel-1',
        threadId: 'thread-1',
        ...(explore ? { explore: true } : {}),
      });

    q.startExploreThread(thread);
    q.enqueue(threadMessage('running'));
    const running = q.claim(1)!;
    q.enqueue(threadMessage('queued-auto-1'));
    q.enqueue(threadMessage('queued-auto-2'));

    expect(q.stopExploreThread('thread-1')).toBe(true);
    q.done(running.rowid);
    expect(q.claim(1)).toBeNull();

    q.startExploreThread(thread);
    q.enqueue(threadMessage('running-2'));
    const running2 = q.claim(1)!;
    q.enqueue(threadMessage('queued-auto-3'));
    q.enqueue(threadMessage('queued-mentioned', false));
    expect(q.stopExploreThread('thread-1')).toBe(true);
    q.done(running2.rowid);
    expect(q.claim(1)?.envelope.id).toBe('queued-mentioned');
    q.close();
  });

  it('fails interrupted runs instead of re-executing, and resumes deliveries', () => {
    const q = new Queue(':memory:');
    q.enqueue(env('1'));
    q.enqueue(env('2', { channelId: 'c2' }));
    const a = q.claim(5)!;
    const b = q.claim(5)!;
    q.setResponse(b.rowid, 'answer');
    q.markSent(b.rowid, 1);
    const { interrupted, resume } = q.recover();
    expect(interrupted.map((j) => j.rowid)).toEqual([a.rowid]);
    expect(resume).toMatchObject([{ rowid: b.rowid, response: 'answer', sent: 1 }]);
    q.done(b.rowid);
    expect(q.claim(5)).toBeNull();
  });
  it('reopens an existing database and keeps its queued jobs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'queue-reopen-'));
    const path = join(dir, 'queue.db');
    try {
      const original = new Queue(path);
      original.enqueue(env('existing'));
      original.close();

      const reopened = new Queue(path);
      expect(reopened.claim(5)?.envelope.id).toBe('existing');
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists explore threads across queue restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'queue-explore-reopen-'));
    const path = join(dir, 'queue.db');
    const thread = {
      threadId: 'thread-1',
      bot: 'disco',
      guildId: 'guild-1',
      startedBy: 'user-1',
      lastActivity: Date.now(),
    };
    try {
      const original = new Queue(path);
      original.startExploreThread(thread);
      expect(original.getExploreThread(thread.threadId)).toEqual(thread);
      original.close();

      const reopened = new Queue(path);
      expect(reopened.getExploreThread(thread.threadId)).toEqual(thread);
      expect(reopened.stopExploreThread(thread.threadId)).toBe(true);
      expect(reopened.getExploreThread(thread.threadId)).toBeNull();
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('expires explore threads after 24 hours without activity', () => {
    const q = new Queue(':memory:');
    const now = 1_700_000_000_000;
    q.startExploreThread({
      threadId: 'old',
      bot: 'disco',
      guildId: 'guild-1',
      startedBy: 'user-1',
      lastActivity: now - 24 * 60 * 60 * 1000,
    });
    q.startExploreThread({
      threadId: 'active',
      bot: 'disco',
      guildId: 'guild-1',
      startedBy: 'user-1',
      lastActivity: now - 24 * 60 * 60 * 1000 + 1,
    });

    expect(q.getExploreThread('old', now)).toBeNull();
    expect(q.getExploreThread('active', now)?.threadId).toBe('active');
    expect(q.touchExploreThread('active', now)).toBe(true);
    expect(q.getExploreThread('active', now)?.lastActivity).toBe(now);
    q.close();
  });

  it('rolls back a failed claim transaction', () => {
    const dir = mkdtempSync(join(tmpdir(), 'queue-rollback-'));
    const path = join(dir, 'queue.db');
    try {
      const seeded = new Queue(path);
      seeded.enqueue(env('rollback'));
      seeded.close();

      const setup = new DatabaseSync(path);
      setup.exec(`CREATE TRIGGER fail_running
        BEFORE UPDATE OF state ON jobs
        WHEN NEW.state = 'running'
        BEGIN SELECT RAISE(ABORT, 'claim failed'); END;`);
      setup.close();

      const failing = new Queue(path);
      expect(() => failing.claim(5)).toThrow('claim failed');
      failing.close();

      const repair = new DatabaseSync(path);
      repair.exec('DROP TRIGGER fail_running');
      repair.close();

      const reopened = new Queue(path);
      expect(reopened.claim(5)?.envelope.id).toBe('rollback');
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps ephemeral jobs in memory with negative rowids and dedupes without SQLite writes', () => {
    withFileQueue((q, db) => {
      const ephemeral = env('ephemeral', { ephemeral: true });
      expect(q.enqueue(ephemeral)).toBe(true);
      expect(q.enqueue(ephemeral)).toBe(false);
      expect((db.prepare('SELECT count(*) AS n FROM jobs').get() as { n: number }).n).toBe(0);
      expect(q.recover()).toEqual({ interrupted: [], resume: [] });

      const job = q.claim(1)!;
      expect(job.rowid).toBeLessThan(0);
      q.setResponse(job.rowid, 'answer');
      q.markSent(job.rowid, 1);
      expect(job).toMatchObject({ response: 'answer', sent: 1 });
      expect(q.claim(1)).toBeNull();
      q.done(job.rowid);
      expect(q.enqueue(ephemeral)).toBe(true);
      const redelivery = q.claim(1)!;
      q.fail(redelivery.rowid, 'failure');
      expect(q.enqueue(ephemeral)).toBe(true);
      q.done(q.claim(1)!.rowid);
      expect(q.claim(1)).toBeNull();
      expect((db.prepare('SELECT count(*) AS n FROM jobs').get() as { n: number }).n).toBe(0);
    });
  });

  it('preserves FIFO across DB and ephemeral enqueues', () => {
    const q = new Queue(':memory:');
    q.enqueue(env('A', { channelId: 'c-a' }));
    q.enqueue(env('E', { channelId: 'c-e', ephemeral: true }));
    q.enqueue(env('B', { channelId: 'c-b' }));

    for (const expected of ['A', 'E', 'B']) {
      const job = q.claim(1)!;
      expect(job.envelope.id).toBe(expected);
      q.done(job.rowid);
    }
    expect(q.claim(1)).toBeNull();
  });

  it('uses timestamp rowids whose longest supported delivery nonce fits Discord', () => {
    const now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    const q = new Queue(':memory:');
    try {
      q.enqueue(env('ephemeral', { ephemeral: true }));
      const rowid = q.claim(1)!.rowid;
      expect(rowid).toBe(-now);
      expect(`${rowid}-9999999999`).toHaveLength(25);
    } finally {
      q.close();
      nowSpy.mockRestore();
    }
  });

  it('serializes a lane shared by ephemeral and database jobs', () => {
    const q = new Queue(':memory:');
    q.enqueue(env('ephemeral', { ephemeral: true }));
    q.enqueue(env('database'));

    const first = q.claim(4)!;
    expect(first.rowid).toBeLessThan(0);
    expect(q.claim(4)).toBeNull();

    q.done(first.rowid);
    const second = q.claim(4)!;
    expect(second.envelope.id).toBe('database');
    q.done(second.rowid);
    expect(q.claim(4)).toBeNull();
  });

  it('counts running jobs on both sides toward the cap', () => {
    const q = new Queue(':memory:');
    q.enqueue(env('ephemeral', { ephemeral: true }));
    q.enqueue(env('database', { channelId: 'c2' }));

    expect(q.claim(2)?.envelope.id).toBe('ephemeral');
    expect(q.claim(2)?.envelope.id).toBe('database');
    q.enqueue(env('waiting', { channelId: 'c3', ephemeral: true }));
    expect(q.claim(2)).toBeNull();
  });

  it('claims the oldest queued job across memory and SQLite', () => {
    const q = new Queue(':memory:');
    q.enqueue(env('database'));
    q.enqueue(env('ephemeral', { channelId: 'c2', ephemeral: true }));

    const first = q.claim(1)!;
    expect(first.envelope.id).toBe('database');
    q.done(first.rowid);
    expect(q.claim(1)?.envelope.id).toBe('ephemeral');
  });

  it('drops ephemeral entries on done and fail', () => {
    const q = new Queue(':memory:');
    q.enqueue(env('done', { ephemeral: true }));
    const done = q.claim(1)!;
    q.done(done.rowid);

    q.enqueue(env('failed', { ephemeral: true }));
    const failed = q.claim(1)!;
    q.fail(failed.rowid, 'failure');

    q.enqueue(env('next', { ephemeral: true }));
    expect(q.claim(1)?.envelope.id).toBe('next');
  });
});

describe('handoff', () => {
  it('stops at the hop limit', () => {
    let e: Envelope | null = env('1');
    for (let i = 0; i < MAX_HOPS; i++) e = handoff(e!, 'b', 'go');
    expect(e!.hops).toBe(MAX_HOPS);
    expect(handoff(e!, 'a', 'go')).toBeNull();
  });

  it('never hands off an ephemeral envelope', () => {
    expect(handoff(env('ephemeral', { ephemeral: true }), 'b', 'go')).toBeNull();
  });
});

describe('delegate', () => {
  it('creates an isolated persona envelope and lane', () => {
    const source = env('1', {
      voice: true,
      attachments: [{ name: 'spec.txt', url: 'https://example.test/spec.txt' }],
    });
    const delegated = delegate(source, 'planner', 'Make a plan.', 0)!;
    const repeated = delegate(source, 'planner', 'Make another plan.', 1)!;

    expect(delegated).toMatchObject({
      id: '1>planner#1.0',
      persona: 'planner',
      text: 'Make a plan.',
      attachments: [],
      voice: false,
      hops: 1,
    });
    expect(repeated.id).toBe('1>planner#1.1');
    expect(repeated.id).not.toBe(delegated.id);
    expect(laneOf(source)).toBe('a:c1:-');
    expect(laneOf(delegated)).toBe('a:planner:c1:-');
  });

  it('stops persona-to-persona delegation and enforces the hop limit', () => {
    expect(delegate(env('1', { persona: 'planner' }), 'engineer', 'Fix this.', 0)).toBeNull();
    expect(delegate(env('2', { hops: MAX_HOPS - 1 }), 'planner', 'Plan this.', 0)?.hops).toBe(MAX_HOPS);
    expect(delegate(env('3', { hops: MAX_HOPS }), 'planner', 'Plan this.', 0)).toBeNull();
  });

  it('never delegates an ephemeral envelope', () => {
    expect(delegate(env('ephemeral', { ephemeral: true }), 'planner', 'Plan this.', 0)).toBeNull();
  });
});

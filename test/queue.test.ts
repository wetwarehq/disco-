import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { delegate, handoff, laneOf, MAX_HOPS, type Envelope } from '../src/envelope.js';
import { Queue } from '../src/queue/queue.js';

const env = (id: string, over: Partial<Envelope> = {}): Envelope => ({
  id, bot: 'a', guildId: 'g', channelId: 'c1', parentChannelId: 'c1', threadId: null,
  userId: 'u', userName: 'u', text: 'hi', attachments: [], hops: 0, ...over,
});

describe('Queue', () => {
  it('dedupes redelivered messages', () => {
    const q = new Queue(':memory:');
    expect(q.enqueue(env('1'))).toBe(true);
    expect(q.enqueue(env('1'))).toBe(false);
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
});

describe('handoff', () => {
  it('stops at the hop limit', () => {
    let e: Envelope | null = env('1');
    for (let i = 0; i < MAX_HOPS; i++) e = handoff(e!, 'b', 'go');
    expect(e!.hops).toBe(MAX_HOPS);
    expect(handoff(e!, 'a', 'go')).toBeNull();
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
});

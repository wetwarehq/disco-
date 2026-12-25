import { describe, expect, it } from 'vitest';
import { handoff, MAX_HOPS, type Envelope } from '../src/envelope.js';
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
});

describe('handoff', () => {
  it('stops at the hop limit', () => {
    let e: Envelope | null = env('1');
    for (let i = 0; i < MAX_HOPS; i++) e = handoff(e!, 'b', 'go');
    expect(e!.hops).toBe(MAX_HOPS);
    expect(handoff(e!, 'a', 'go')).toBeNull();
  });
});

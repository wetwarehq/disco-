import { describe, expect, it } from 'vitest';
import {
  STEER_DOMAIN,
  STEER_PROTOCOL,
  SteerOutbox,
  isTerminalSteerState,
  joinSteerState,
  type SteerState,
} from './steer.js';

const states: SteerState[] = [
  { kind: 'Pending' },
  { kind: 'Leased', attempt: 1, failedAttempt: 0 },
  { kind: 'Leased', attempt: 2, failedAttempt: 2 },
  { kind: 'Leased', attempt: 3, failedAttempt: 1 },
  { kind: 'Cancelled', interruptedByEpoch: 1 },
  { kind: 'Cancelled', interruptedByEpoch: 4 },
  { kind: 'Dead', reason: '' },
  { kind: 'Dead', reason: 'alpha' },
  { kind: 'Dead', reason: 'zeta' },
  { kind: 'Done', messageId: '' },
  { kind: 'Done', messageId: 'resumed:1:0' },
  { kind: 'Done', messageId: 'webhook:9:1' },
  { kind: 'Done', messageId: '111111111111111111' },
  { kind: 'Done', messageId: '222222222222222222' },
];

function defer(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('STEER/0 join-semilattice', () => {
  it('names the protocol and domain', () => {
    expect(STEER_PROTOCOL).toBe('STEER/0');
    expect(STEER_DOMAIN).toBe('Discord.Messages');
  });

  it('is commutative, associative, and idempotent across lifecycle states', () => {
    for (const left of states) {
      expect(joinSteerState(left, left)).toEqual(left);
      for (const right of states) {
        expect(joinSteerState(left, right)).toEqual(joinSteerState(right, left));
        for (const third of states) {
          expect(joinSteerState(joinSteerState(left, right), third)).toEqual(
            joinSteerState(left, joinSteerState(right, third)),
          );
        }
      }
    }
  });

  it('lets Done(messageId) dominate Cancelled, Dead, Leased, and Pending', () => {
    const done = { kind: 'Done' as const, messageId: '111111111111111111' };
    for (const state of states) {
      if (state.kind === 'Done' && state.messageId === '222222222222222222') {
        expect(joinSteerState(state, done)).toEqual(done);
        continue;
      }
      if (state.kind === 'Done' && state.messageId && !/^\d{17,22}$/.test(state.messageId)) {
        expect(joinSteerState(state, done)).toEqual(done);
        continue;
      }
      if (state.kind !== 'Done') expect(joinSteerState(state, done)).toEqual(done);
    }
    expect(joinSteerState({ kind: 'Done', messageId: 'resumed:1:0' }, done)).toEqual(done);
    expect(
      joinSteerState(
        { kind: 'Done', messageId: '222222222222222222' },
        { kind: 'Done', messageId: '111111111111111111' },
      ),
    ).toEqual(done);
  });

  it('merges same-height leases, cancels, and dead reasons deterministically', () => {
    expect(
      joinSteerState(
        { kind: 'Leased', attempt: 1, failedAttempt: 0 },
        { kind: 'Leased', attempt: 4, failedAttempt: 2 },
      ),
    ).toEqual({ kind: 'Leased', attempt: 4, failedAttempt: 2 });
    expect(
      joinSteerState(
        { kind: 'Cancelled', interruptedByEpoch: 2 },
        { kind: 'Cancelled', interruptedByEpoch: 5 },
      ),
    ).toEqual({ kind: 'Cancelled', interruptedByEpoch: 5 });
    expect(joinSteerState({ kind: 'Dead', reason: 'alpha' }, { kind: 'Dead', reason: 'zeta' })).toEqual({
      kind: 'Dead',
      reason: 'zeta',
    });
  });

  it('treats Done, Cancelled, and Dead as terminal', () => {
    expect(isTerminalSteerState({ kind: 'Pending' })).toBe(false);
    expect(isTerminalSteerState({ kind: 'Leased', attempt: 1, failedAttempt: 0 })).toBe(false);
    expect(isTerminalSteerState({ kind: 'Cancelled', interruptedByEpoch: 1 })).toBe(true);
    expect(isTerminalSteerState({ kind: 'Dead', reason: 'nope' })).toBe(true);
    expect(isTerminalSteerState({ kind: 'Done', messageId: 'm' })).toBe(true);
  });
});

describe('SteerOutbox', () => {
  it('keeps the original rank, parent, and epoch on idempotent enqueue', () => {
    const outbox = new SteerOutbox();
    const first = outbox.enqueue({ key: 'k', scope: 's', parent: 'p', epoch: 3 });
    const second = outbox.enqueue({
      key: 'k',
      scope: 's',
      parent: 'other',
      epoch: 9,
      initialState: { kind: 'Leased', attempt: 1, failedAttempt: 0 },
    });
    expect(second).toBe(first);
    expect(second.rank).toBe(1);
    expect(second.parent).toBe('p');
    expect(second.epoch).toBe(3);
    expect(second.state).toEqual({ kind: 'Leased', attempt: 1, failedAttempt: 0 });
  });

  it('assigns strictly ascending ranks and drains concurrent batches in FIFO order', async () => {
    const outbox = new SteerOutbox();
    const order: string[] = [];
    const hold0 = defer();
    const hold1 = defer();
    const started0 = defer();
    const started1 = defer();
    const batch = (name: string, hold?: { promise: Promise<void>; resolve: () => void }, started?: { promise: Promise<void>; resolve: () => void }) =>
      [0, 1].map((index) => ({
        key: `${name}${index}`,
        scope: 's',
        send: async () => {
          order.push(`${name}${index}`);
          if (index === 0 && started && hold) {
            started.resolve();
            await hold.promise;
          }
          return { messageId: `${name}${index}`, value: `${name}${index}` };
        },
      }));

    const first = outbox.drain('s', batch('a', hold0, started0));
    const second = outbox.drain('s', batch('b', hold1, started1));
    await started0.promise;
    await Promise.resolve();
    expect(order).toEqual(['a0']);
    hold0.resolve();
    await started1.promise;
    expect(order).toEqual(['a0', 'a1', 'b0']);
    hold1.resolve();
    const [left, right] = await Promise.all([first, second]);
    expect(order).toEqual(['a0', 'a1', 'b0', 'b1']);
    expect([...left.outcomes, ...right.outcomes].map((outcome) => outcome.record.rank)).toEqual([1, 2, 3, 4]);
    expect(left.halted).toBe(false);
    expect(right.halted).toBe(false);
  });

  it('sends a retried batch in rank order even when the caller reverses keys', async () => {
    const outbox = new SteerOutbox();
    outbox.enqueue({ key: 'a', scope: 's' });
    outbox.enqueue({ key: 'b', scope: 's' });
    const order: string[] = [];
    await outbox.drain('s', [
      {
        key: 'b',
        scope: 's',
        send: async () => {
          order.push('b');
          return { messageId: 'mb', value: 'b' };
        },
      },
      {
        key: 'a',
        scope: 's',
        send: async () => {
          order.push('a');
          return { messageId: 'ma', value: 'a' };
        },
      },
    ]);
    expect(order).toEqual(['a', 'b']);
  });

  it('deduplicates a succeeded head and retries only the released lease', async () => {
    const outbox = new SteerOutbox();
    const sends: string[] = [];
    let failMiddle = true;
    const items = [0, 1, 2].map((index) => ({
      key: `k${index}`,
      scope: 's',
      send: async () => {
        sends.push(`k${index}`);
        if (index === 1 && failMiddle) throw new Error('transient');
        return { messageId: `m${index}`, value: index };
      },
    }));

    await expect(outbox.drain('s', items)).rejects.toThrow('transient');
    expect(sends).toEqual(['k0', 'k1']);
    expect(outbox.get('s', 'k0')?.state).toEqual({ kind: 'Done', messageId: 'm0' });
    expect(outbox.get('s', 'k1')?.state).toEqual({ kind: 'Leased', attempt: 1, failedAttempt: 1 });
    expect(outbox.get('s', 'k2')?.state).toEqual({ kind: 'Pending' });

    failMiddle = false;
    sends.length = 0;
    const retried = await outbox.drain('s', items);
    expect(sends).toEqual(['k1', 'k2']);
    expect(retried.outcomes.map((outcome) => outcome.deduplicated)).toEqual([true, false, false]);
    expect(retried.outcomes.map((outcome) => outcome.record.state)).toEqual([
      { kind: 'Done', messageId: 'm0' },
      { kind: 'Done', messageId: 'm1' },
      { kind: 'Done', messageId: 'm2' },
    ]);
  });

  it('moves a permanent failure to Dead and does not resend it', async () => {
    const outbox = new SteerOutbox();
    const sends: string[] = [];
    const item = {
      key: 'k',
      scope: 's',
      isPermanentError: () => true,
      send: async () => {
        sends.push('once');
        throw new Error('nope');
      },
    };
    const failed = await outbox.drain('s', [item]);
    expect(failed.outcomes[0]?.record.state).toEqual({ kind: 'Dead', reason: 'nope' });
    expect(sends).toEqual(['once']);
    sends.length = 0;
    const retried = await outbox.drain('s', [item]);
    expect(sends).toEqual([]);
    expect(retried.outcomes[0]?.record.state).toEqual({ kind: 'Dead', reason: 'nope' });
    expect(retried.outcomes[0]?.deduplicated).toBe(false);
  });

  it('finishes an in-flight send and cancels only the lower-epoch tail', async () => {
    const outbox = new SteerOutbox();
    expect(outbox.advanceEpoch('s')).toBe(1);
    const sends: number[] = [];
    const hold = defer();
    const started = defer();
    const draining = outbox.drain(
      's',
      [0, 1, 2].map((index) => ({
        key: `k${index}`,
        scope: 's',
        epoch: 1,
        send: async () => {
          sends.push(index);
          if (index === 0) {
            started.resolve();
            await hold.promise;
          }
          return { messageId: `m${index}`, value: index };
        },
      })),
    );
    await started.promise;
    expect(outbox.advanceEpoch('s')).toBe(2);
    expect(outbox.get('s', 'k0')?.state).toEqual({ kind: 'Leased', attempt: 1, failedAttempt: 0 });
    expect(outbox.get('s', 'k1')?.state).toEqual({ kind: 'Cancelled', interruptedByEpoch: 2 });
    expect(outbox.get('s', 'k2')?.state).toEqual({ kind: 'Cancelled', interruptedByEpoch: 2 });
    hold.resolve();
    const result = await draining;
    expect(sends).toEqual([0]);
    expect(result.halted).toBe(true);
    expect(result.outcomes.map((outcome) => outcome.record.state)).toEqual([
      { kind: 'Done', messageId: 'm0' },
      { kind: 'Cancelled', interruptedByEpoch: 2 },
      { kind: 'Cancelled', interruptedByEpoch: 2 },
    ]);

    const next = await outbox.drain('s', [
      {
        key: 'next',
        scope: 's',
        epoch: 2,
        send: async () => ({ messageId: 'm-next', value: 'next' }),
      },
    ]);
    expect(next.halted).toBe(false);
    expect(next.outcomes[0]?.record.state).toEqual({ kind: 'Done', messageId: 'm-next' });
  });

  it('cancels a cross-channel record when its turn scope epoch advances', async () => {
    const outbox = new SteerOutbox();
    outbox.advanceEpoch('turn', 1);
    const sends: string[] = [];
    const hold = defer();
    const started = defer();
    const draining = outbox.drain('other', [
      {
        key: 'head',
        scope: 'other',
        turnScope: 'turn',
        epoch: 1,
        send: async () => {
          sends.push('head');
          started.resolve();
          await hold.promise;
          return { messageId: '111111111111111111', value: 'head' };
        },
      },
      {
        key: 'tail',
        scope: 'other',
        turnScope: 'turn',
        epoch: 1,
        send: async () => {
          sends.push('tail');
          return { messageId: '222222222222222222', value: 'tail' };
        },
      },
    ]);
    await started.promise;
    outbox.advanceEpoch('turn');
    hold.resolve();
    const result = await draining;
    expect(sends).toEqual(['head']);
    expect(result.halted).toBe(true);
    expect(outbox.get('other', 'tail')?.state).toEqual({ kind: 'Cancelled', interruptedByEpoch: 2 });
    expect(outbox.get('other', 'head')?.state).toEqual({ kind: 'Done', messageId: '111111111111111111' });
  });

  it('evicts the oldest terminal records without resetting epoch or rank', () => {
    const outbox = new SteerOutbox(2);
    outbox.advanceEpoch('s', 3);
    outbox.enqueue({ key: 'a', scope: 's', initialState: { kind: 'Done', messageId: '1' } });
    outbox.enqueue({ key: 'b', scope: 's', initialState: { kind: 'Done', messageId: '2' } });
    const kept = outbox.enqueue({ key: 'c', scope: 's' });
    expect(outbox.get('s', 'a')).toBeUndefined();
    expect(outbox.get('s', 'b')).toBeDefined();
    expect(kept.state.kind).toBe('Pending');
    expect(outbox.getEpoch('s')).toBe(3);
    expect(outbox.enqueue({ key: 'd', scope: 's' }).rank).toBe(4);
  });
});

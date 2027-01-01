/**
 * STEER/0 — monotone join-semilattice outbox for Discord.Messages.
 * Pure in-memory algebra: no I/O, no repository imports.
 */

export const STEER_PROTOCOL = 'STEER/0' as const;
export const STEER_DOMAIN = 'Discord.Messages' as const;

/** Truthy marker some bridges return when a higher-epoch H2A interrupt halts a send. */
export const STEER_HALTED = 'SteerHalted' as const;

export type SteerState =
  | { readonly kind: 'Pending' }
  | { readonly kind: 'Leased'; readonly attempt: number; readonly failedAttempt: number }
  | { readonly kind: 'Cancelled'; readonly interruptedByEpoch: number }
  | { readonly kind: 'Dead'; readonly reason: string }
  | { readonly kind: 'Done'; readonly messageId: string };

export interface SteerRecord {
  readonly key: string;
  readonly scope: string;
  readonly turnScope?: string;
  readonly parent: string | null;
  readonly rank: number;
  readonly epoch: number;
  state: SteerState;
}

export interface SteerEnqueueInput {
  key: string;
  scope: string;
  turnScope?: string;
  parent?: string | null;
  epoch?: number;
  initialState?: SteerState;
}

export interface SteerDrainItem<T> {
  key: string;
  scope: string;
  turnScope?: string;
  parent?: string | null;
  epoch?: number;
  /** Already-delivered chunk. Joined straight to Done so a resume does not resend. */
  preDoneMessageId?: string;
  send: (record: SteerRecord) => Promise<{ messageId: string; value: T }>;
  onDeduplicated?: (record: SteerRecord & { state: { kind: 'Done'; messageId: string } }) => void | Promise<void>;
  isPermanentError?: (err: unknown) => boolean;
}

export interface SteerDrainOutcome<T> {
  record: SteerRecord;
  value?: T;
  deduplicated: boolean;
}

export interface SteerDrainResult<T> {
  outcomes: SteerDrainOutcome<T>[];
  halted: boolean;
}

const SNOWFLAKE_RE = /^\d{17,22}$/;

function steerHeight(state: SteerState): number {
  switch (state.kind) {
    case 'Pending':
      return 0;
    case 'Leased':
      return 1;
    case 'Cancelled':
      return 2;
    case 'Dead':
      return 3;
    case 'Done':
      return 4;
    default: {
      const unreachable: never = state;
      return unreachable;
    }
  }
}

function preferMessageId(left: string, right: string): string {
  if (left === right) return left;
  const leftReal = SNOWFLAKE_RE.test(left);
  const rightReal = SNOWFLAKE_RE.test(right);
  if (leftReal !== rightReal) return leftReal ? left : right;
  if (!left) return right;
  if (!right) return left;
  return left < right ? left : right;
}

/** Commutative, associative, idempotent join. Done(messageId) dominates every non-Done state. */
export function joinSteerState(left: SteerState, right: SteerState): SteerState {
  const leftHeight = steerHeight(left);
  const rightHeight = steerHeight(right);
  if (leftHeight > rightHeight) return left;
  if (rightHeight > leftHeight) return right;
  switch (left.kind) {
    case 'Pending':
      return left;
    case 'Leased': {
      if (right.kind !== 'Leased') return left;
      return {
        kind: 'Leased',
        attempt: Math.max(left.attempt, right.attempt),
        failedAttempt: Math.max(left.failedAttempt, right.failedAttempt),
      };
    }
    case 'Cancelled': {
      if (right.kind !== 'Cancelled') return left;
      return {
        kind: 'Cancelled',
        interruptedByEpoch: Math.max(left.interruptedByEpoch, right.interruptedByEpoch),
      };
    }
    case 'Dead': {
      if (right.kind !== 'Dead') return left;
      return { kind: 'Dead', reason: left.reason >= right.reason ? left.reason : right.reason };
    }
    case 'Done': {
      if (right.kind !== 'Done') return left;
      return { kind: 'Done', messageId: preferMessageId(left.messageId, right.messageId) };
    }
    default: {
      const unreachable: never = left;
      return unreachable;
    }
  }
}

export function isTerminalSteerState(state: SteerState): boolean {
  return state.kind === 'Done' || state.kind === 'Cancelled' || state.kind === 'Dead';
}

export function isSteerHaltedOutput(output: string): boolean {
  return output.length === 0 || output === STEER_HALTED;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface ScopeBucket {
  epoch: number;
  nextRank: number;
  records: Map<string, SteerRecord>;
  drainTail: Promise<void>;
}

const DEFAULT_MAX_ENTRIES_PER_SCOPE = 512;

export class SteerOutbox {
  private readonly scopes = new Map<string, ScopeBucket>();

  constructor(private readonly maxEntriesPerScope = DEFAULT_MAX_ENTRIES_PER_SCOPE) {}

  getEpoch(scope: string): number {
    return this.scopes.get(scope)?.epoch ?? 0;
  }

  get(scope: string, key: string): SteerRecord | undefined {
    return this.scopes.get(scope)?.records.get(key);
  }

  /**
   * Monotone epoch bump. Pending and released (retryable) leases below the new epoch
   * join Cancelled. An in-flight lease (failedAttempt < attempt) finishes its HTTP call.
   */
  advanceEpoch(scope: string, targetEpoch?: number): number {
    const bucket = this.bucket(scope);
    const epoch = Math.max(bucket.epoch, targetEpoch ?? bucket.epoch + 1);
    bucket.epoch = epoch;
    for (const other of this.scopes.values()) {
      for (const record of other.records.values()) {
        if (record.scope !== scope && record.turnScope !== scope) continue;
        if (record.epoch >= epoch || isTerminalSteerState(record.state)) continue;
        if (record.state.kind === 'Leased' && record.state.failedAttempt < record.state.attempt) continue;
        record.state = joinSteerState(record.state, { kind: 'Cancelled', interruptedByEpoch: epoch });
      }
    }
    return epoch;
  }

  enqueue(input: SteerEnqueueInput): SteerRecord {
    const bucket = this.bucket(input.scope);
    const existing = bucket.records.get(input.key);
    if (existing) {
      existing.state = joinSteerState(existing.state, input.initialState ?? { kind: 'Pending' });
      return existing;
    }
    const epoch = input.epoch ?? bucket.epoch;
    let state = input.initialState ?? { kind: 'Pending' };
    const effective = this.effectiveEpoch(input.scope, input.turnScope);
    if (epoch < effective) {
      state = joinSteerState(state, { kind: 'Cancelled', interruptedByEpoch: effective });
    }
    const record: SteerRecord = {
      key: input.key,
      scope: input.scope,
      ...(input.turnScope !== undefined ? { turnScope: input.turnScope } : {}),
      parent: input.parent ?? null,
      rank: bucket.nextRank++,
      epoch,
      state,
    };
    bucket.records.set(record.key, record);
    this.evict(bucket);
    return record;
  }

  /**
   * Enqueue the batch synchronously (contiguous ranks), then drain it on the scope mutex
   * in ascending rank. A transient send failure releases the lease and rejects; earlier
   * Done records stay Done.
   */
  drain<T>(scope: string, items: readonly SteerDrainItem<T>[]): Promise<SteerDrainResult<T>> {
    const prepared = items.map((item) => ({
      item,
      record: this.enqueue({
        key: item.key,
        scope: item.scope,
        ...(item.turnScope !== undefined ? { turnScope: item.turnScope } : {}),
        ...(item.parent !== undefined ? { parent: item.parent } : {}),
        ...(item.epoch !== undefined ? { epoch: item.epoch } : {}),
        ...(item.preDoneMessageId !== undefined
          ? { initialState: { kind: 'Done', messageId: item.preDoneMessageId } }
          : {}),
      }),
    }));
    const bucket = this.bucket(scope);
    const run = bucket.drainTail.then(() => this.process(prepared));
    bucket.drainTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private bucket(scope: string): ScopeBucket {
    let bucket = this.scopes.get(scope);
    if (!bucket) {
      bucket = { epoch: 0, nextRank: 1, records: new Map(), drainTail: Promise.resolve() };
      this.scopes.set(scope, bucket);
    }
    return bucket;
  }

  private effectiveEpoch(scope: string, turnScope?: string): number {
    const scopeEpoch = this.scopes.get(scope)?.epoch ?? 0;
    const turnEpoch = turnScope ? (this.scopes.get(turnScope)?.epoch ?? 0) : 0;
    return Math.max(scopeEpoch, turnEpoch);
  }

  private evict(bucket: ScopeBucket): void {
    if (bucket.records.size <= this.maxEntriesPerScope) return;
    const oldest = [...bucket.records.values()].sort((left, right) => left.rank - right.rank);
    for (const record of oldest) {
      if (bucket.records.size <= this.maxEntriesPerScope) break;
      if (!isTerminalSteerState(record.state)) continue;
      bucket.records.delete(record.key);
    }
  }

  private async process<T>(
    prepared: { item: SteerDrainItem<T>; record: SteerRecord }[],
  ): Promise<SteerDrainResult<T>> {
    const ordered = [...prepared].sort((left, right) => left.record.rank - right.record.rank);
    const outcomes: SteerDrainOutcome<T>[] = [];
    let halted = false;
    for (const { item, record } of ordered) {
      if (record.state.kind === 'Done') {
        const done = record as SteerRecord & { state: { kind: 'Done'; messageId: string } };
        await item.onDeduplicated?.(done);
        outcomes.push({ record, deduplicated: true });
        continue;
      }
      const effective = this.effectiveEpoch(record.scope, record.turnScope);
      if (record.epoch < effective || record.state.kind === 'Cancelled') {
        record.state = joinSteerState(record.state, { kind: 'Cancelled', interruptedByEpoch: effective });
        halted = true;
        outcomes.push({ record, deduplicated: false });
        continue;
      }
      if (record.state.kind === 'Dead') {
        outcomes.push({ record, deduplicated: false });
        continue;
      }
      const prevAttempt = record.state.kind === 'Leased' ? record.state.attempt : 0;
      const prevFailed = record.state.kind === 'Leased' ? record.state.failedAttempt : 0;
      const attempt = prevAttempt + 1;
      record.state = joinSteerState(record.state, { kind: 'Leased', attempt, failedAttempt: prevFailed });
      try {
        const sent = await item.send(record);
        const messageId = typeof sent.messageId === 'string' ? sent.messageId : '';
        record.state = joinSteerState(record.state, { kind: 'Done', messageId });
        outcomes.push({ record, value: sent.value, deduplicated: false });
      } catch (err) {
        if (item.isPermanentError?.(err)) {
          record.state = joinSteerState(record.state, { kind: 'Dead', reason: errorMessage(err) });
          outcomes.push({ record, deduplicated: false });
          continue;
        }
        record.state = joinSteerState(record.state, { kind: 'Leased', attempt, failedAttempt: attempt });
        throw err;
      }
    }
    return { outcomes, halted };
  }
}

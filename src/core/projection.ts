/**
 * Normative append-only log + disposable view projection (diogenes R8).
 * SQLite tables/caches are strictly rebuildable from cursor 0.
 */

export interface LogEntry<T = unknown> {
  readonly seq: number;
  readonly id: string;
  readonly parents: readonly string[];
  readonly payload: T;
}

export interface LogStore<T = unknown> {
  append(id: string, parents: readonly string[], payload: T): LogEntry<T>;
  since(cursor: number): readonly LogEntry<T>[];
  head(): string | null;
}

export interface Projection<T = unknown, S = unknown> {
  readonly name: string;
  readonly cursor: number;
  reset(): void;
  apply(entry: LogEntry<T>): void;
  state(): S;
}

/** Replay all entries since projection.cursor (or from 0 after reset()). */
export function catchUpProjection<T, S>(
  store: LogStore<T>,
  projection: Projection<T, S>,
): number {
  const entries = store.since(projection.cursor);
  for (const entry of entries) {
    projection.apply(entry);
  }
  return entries.length;
}

/** Wipe a disposable view and rebuild deterministically from cursor 0. */
export function rebuildProjection<T, S>(
  store: LogStore<T>,
  projection: Projection<T, S>,
): S {
  projection.reset();
  catchUpProjection(store, projection);
  return projection.state();
}

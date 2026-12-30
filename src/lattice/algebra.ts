import type { JoinSemilattice } from './core.js';
import type { Lattice } from '../core/primitives.js';

/**
 * Six-operation bounded lattice. `bot` / `top` are nullary so this can sit
 * beside `JoinSemilattice<T>` (`src/lattice/core.ts`) without editing it.
 * `src/core/primitives.ts` `Lattice<T>` stores `bottom` / `top` as values;
 * `toCoreLattice` / `fromCoreLattice` adapt between the two layouts.
 */
export interface BoundedLattice<T> {
  bot(): T;
  top(): T;
  join(a: T, b: T): T;
  meet(a: T, b: T): T;
  leq(a: T, b: T): boolean;
  fix(initial: T, step: (current: T) => T, maxIterations?: number): T;
}

/**
 * `JoinSemilattice<T>` plus the 6-op algebra.
 * `bottom` aliases `bot` and `equals` is the induced equivalence so existing
 * consumers (`EffectLattice.bottom` / `.equals`, `memoryClaimLattice`) keep working.
 */
export type BridgedBoundedLattice<T> = BoundedLattice<T> & JoinSemilattice<T> & {
  bottom(): T;
  equals(a: T, b: T): boolean;
};

/** Carrier operations. At least one of `leq` or `equals` is required. */
export interface BoundedLatticeSpec<T> {
  bot: () => T;
  top: () => T;
  join: (a: T, b: T) => T;
  meet: (a: T, b: T) => T;
  leq?: (a: T, b: T) => boolean;
  equals?: (a: T, b: T) => boolean;
}

const DEFAULT_FIX_ITERATIONS = 64;

/**
 * Kleene iteration over a join-semilattice.
 *
 * `src/lattice/core.ts` is protected and does not export `fixpoint`. Equality
 * is `leq` in both directions; the default bound matches `solveFixpoint`.
 */
function fixpoint<T>(
  semilattice: JoinSemilattice<T>,
  initial: T,
  step: (current: T) => T,
  maxIterations = DEFAULT_FIX_ITERATIONS,
): T {
  let current = initial;
  for (let i = 0; i < maxIterations; i += 1) {
    const next = step(current);
    if (semilattice.leq(next, current) && semilattice.leq(current, next)) return current;
    current = next;
  }
  return current;
}

export function defineBoundedLattice<T>(spec: BoundedLatticeSpec<T>): BridgedBoundedLattice<T> {
  if (!spec.leq && !spec.equals) {
    throw new Error('defineBoundedLattice requires leq or equals');
  }
  const leq = (a: T, b: T): boolean => (spec.leq ? spec.leq(a, b) : spec.equals!(spec.join(a, b), b));
  const equals = (a: T, b: T): boolean => (spec.equals ? spec.equals(a, b) : leq(a, b) && leq(b, a));
  const semilattice: JoinSemilattice<T> = {
    bot: spec.bot,
    top: spec.top,
    isTop: (value) => equals(value, spec.top()),
    leq,
    join: spec.join,
  };
  const defined: BridgedBoundedLattice<T> = {
    bot: spec.bot,
    top: spec.top,
    bottom: spec.bot,
    join: spec.join,
    meet: spec.meet,
    leq,
    equals,
    isTop: semilattice.isTop,
    fix(initial, step, maxIterations) {
      return fixpoint(semilattice, initial, step, maxIterations);
    },
  };
  return Object.freeze(defined);
}

/** Adapter onto `JoinSemilattice<T>`. `bottom` / `equals` mirror the spec shape. */
export function toJoinSemilattice<T>(lattice: BoundedLattice<T>): JoinSemilattice<T> & {
  bottom(): T;
  equals(a: T, b: T): boolean;
} {
  const equals = (a: T, b: T): boolean => lattice.leq(a, b) && lattice.leq(b, a);
  return {
    bot: () => lattice.bot(),
    bottom: () => lattice.bot(),
    top: () => lattice.top(),
    isTop: (value) => equals(value, lattice.top()),
    leq: (a, b) => lattice.leq(a, b),
    join: lattice.join,
    equals,
  };
}

/** `BoundedLattice` → `Lattice<T>` (`bottom` / `top` are values, not thunks). */
export function toCoreLattice<T>(lattice: BoundedLattice<T>): Lattice<T> {
  return {
    get bottom() {
      return lattice.bot();
    },
    get top() {
      return lattice.top();
    },
    leq: (a, b) => lattice.leq(a, b),
    join: (a, b) => lattice.join(a, b),
    meet: (a, b) => lattice.meet(a, b),
  };
}

/** `Lattice<T>` → bridged 6-op algebra. `widen` / `narrow` are not part of this algebra. */
export function fromCoreLattice<T>(lattice: Lattice<T>): BridgedBoundedLattice<T> {
  return defineBoundedLattice({
    bot: () => lattice.bottom,
    top: () => lattice.top,
    join: (a, b) => lattice.join(a, b),
    meet: (a, b) => lattice.meet(a, b),
    leq: (a, b) => lattice.leq(a, b),
  });
}

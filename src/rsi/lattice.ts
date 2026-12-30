import { defineBoundedLattice, type BridgedBoundedLattice } from '../lattice/algebra.js';

export interface Rewrite {
  id: string;
  target: string;
  form: string;
  cost: number;
  commutesWith?: readonly string[];
}

export interface Candidate {
  invariants: ReadonlySet<string>;
  rewrites: ReadonlyMap<string, Rewrite>;
  conflict: boolean;
  conflictReason?: string;
}

export function bottom(invariants: Iterable<string> = []): Candidate {
  return { invariants: new Set(invariants), rewrites: new Map(), conflict: false };
}

export function top(reason?: string): Candidate {
  return { ...bottom(), conflict: true, ...(reason === undefined ? {} : { conflictReason: reason }) };
}

export function rewriteTuple(rewrite: Rewrite) {
  return [rewrite.id, rewrite.target, rewrite.form, String(rewrite.cost),
    [...new Set(rewrite.commutesWith)].sort()] as const;
}

export function candidateKey(value: Candidate): string {
  if (value.conflict) return 'null';
  return JSON.stringify([
    [...value.invariants].sort(),
    [...value.rewrites.keys()].sort().map((id) => [id, rewriteTuple(value.rewrites.get(id)!)]),
  ]);
}

function sameRewrite(left: Rewrite, right: Rewrite): boolean {
  return JSON.stringify(rewriteTuple(left)) === JSON.stringify(rewriteTuple(right));
}

export function leq(left: Candidate, right: Candidate): boolean {
  if (right.conflict) return true;
  if (left.conflict) return false;
  for (const invariant of left.invariants) if (!right.invariants.has(invariant)) return false;
  for (const [id, rewrite] of left.rewrites) {
    const other = right.rewrites.get(id);
    if (!other || !sameRewrite(rewrite, other)) return false;
  }
  return true;
}

export function eq(left: Candidate, right: Candidate): boolean {
  return leq(left, right) && leq(right, left);
}

export function join(left: Candidate, right: Candidate): Candidate {
  if (left.conflict || right.conflict) return top();
  const rewrites = new Map(left.rewrites);
  for (const [id, rewrite] of right.rewrites) {
    const previous = rewrites.get(id);
    if (previous) {
      if (!sameRewrite(previous, rewrite)) return top('incompatible rewrites with the same id');
      continue;
    }
    for (const other of rewrites.values()) {
      if (rewrite.target === other.target
        && !rewrite.commutesWith?.includes(other.id) && !other.commutesWith?.includes(rewrite.id)) {
        return top('non-commuting rewrites on the same target');
      }
    }
    rewrites.set(id, rewrite);
  }
  return { invariants: new Set([...left.invariants, ...right.invariants]), rewrites, conflict: false };
}

export function meet(left: Candidate, right: Candidate): Candidate {
  if (left.conflict) return right;
  if (right.conflict) return left;
  const shared = bottom([...left.invariants].filter((invariant) => right.invariants.has(invariant)));
  const rewrites = new Map<string, Rewrite>();
  for (const [id, rewrite] of left.rewrites) {
    const other = right.rewrites.get(id);
    if (other && sameRewrite(rewrite, other)) rewrites.set(id, rewrite);
  }
  return { ...shared, rewrites };
}

export function candidate(invariants: Iterable<string>, rewrites: Iterable<Rewrite>): Candidate {
  let value = bottom(invariants);
  for (const rewrite of rewrites) {
    value = join(value, { ...bottom(), rewrites: new Map([[rewrite.id, rewrite]]) });
    if (value.conflict) return value;
  }
  return value;
}

export const candidateLattice: BridgedBoundedLattice<Candidate> = defineBoundedLattice<Candidate>({
  bot: () => bottom(),
  top: () => top(),
  join,
  meet,
  leq,
  equals: eq,
});

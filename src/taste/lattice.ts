/** Each axis holds two values that exclude each other; a text with neither leaves the axis unknown. */
export const TASTE_AXES = [
  ['framing:close', 'framing:wide'],
  ['palette:warm', 'palette:cool'],
  ['light:bright', 'light:dark'],
  ['detail:minimal', 'detail:dense'],
  ['look:realistic', 'look:stylised'],
  ['mood:playful', 'mood:serious'],
  ['energy:calm', 'energy:intense'],
  ['subject:character', 'subject:object'],
] as const;

export type TasteAttribute = (typeof TASTE_AXES)[number][number];
export const TASTE_ATTRIBUTES: readonly TasteAttribute[] = TASTE_AXES.flat();

/** A set of attributes as bits, in `TASTE_ATTRIBUTES` order. More bits means more constrained. */
export type Mask = number;
export const FULL_MASK: Mask = (1 << TASTE_ATTRIBUTES.length) - 1;

export interface Implication {
  premise: Mask;
  conclusion: Mask;
}

const EXCLUSIONS: readonly Mask[] = TASTE_AXES.map((_, axis) => 0b11 << (axis * 2));

export function toMask(attributes: Iterable<string>): Mask {
  let mask = 0;
  for (const attribute of attributes) {
    const index = TASTE_ATTRIBUTES.indexOf(attribute as TasteAttribute);
    if (index >= 0) mask |= 1 << index;
  }
  return mask;
}

export function toAttributes(mask: Mask): TasteAttribute[] {
  return TASTE_ATTRIBUTES.filter((_, index) => mask & (1 << index));
}

export const leq = (a: Mask, b: Mask): boolean => (a & b) === a;

/** True for ⊤: the constraints ask for both values of one axis. */
export function isContradiction(mask: Mask): boolean {
  return EXCLUSIONS.some((pair) => (mask & pair) === pair);
}

export function dropContradictions(mask: Mask): Mask {
  return EXCLUSIONS.reduce((out, pair) => ((out & pair) === pair ? out & ~pair : out), mask);
}

/**
 * Consistent attribute sets closed under accepted implications, ordered by inclusion.
 * Only covering edges are stored; order between distant nodes comes from the masks.
 */
export class TasteLattice {
  private readonly above = new Map<Mask, Set<Mask>>([[0, new Set()]]);

  constructor(
    readonly active: Mask = FULL_MASK,
    private readonly implications: readonly Implication[] = [],
  ) {
    if (this.close(0) !== 0) throw new Error('taste implications must have a premise');
  }

  /** Smallest closed set over the active attributes that contains `mask`. */
  close(mask: Mask): Mask {
    let closed = mask & this.active;
    for (let before = -1; before !== closed; ) {
      before = closed;
      for (const { premise, conclusion } of this.implications) {
        if (leq(premise, closed)) closed |= conclusion & this.active;
      }
    }
    return closed;
  }

  /** Adds the node for `mask`, relinking only its neighbours; null when it is a contradiction. */
  insert(mask: Mask): Mask | null {
    const node = this.close(mask);
    if (isContradiction(node)) return null;
    if (this.above.has(node)) return node;
    const nodes = [...this.above.keys()];
    const below = nodes.filter((other) => leq(other, node));
    const over = nodes.filter((other) => leq(node, other));
    const lowers = below.filter((a) => !below.some((b) => a !== b && leq(a, b)));
    const uppers = over.filter((a) => !over.some((b) => a !== b && leq(b, a)));
    this.above.set(node, new Set(uppers));
    for (const lower of lowers) {
      const covers = this.above.get(lower)!;
      for (const upper of uppers) covers.delete(upper);
      covers.add(node);
    }
    return node;
  }

  nodes(): Mask[] {
    return [...this.above.keys()];
  }

  covers(): [lower: Mask, upper: Mask][] {
    return [...this.above].flatMap(([lower, uppers]) => [...uppers].map((upper): [Mask, Mask] => [lower, upper]));
  }

  /** The coarsening map from a finer lattice's node into this one. */
  project(node: Mask): Mask {
    return this.close(node);
  }
}

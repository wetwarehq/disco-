import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import type { Lattice } from '../src/core/primitives.js';
import {
  defineBoundedLattice,
  fromCoreLattice,
  toCoreLattice,
  toJoinSemilattice,
  type BridgedBoundedLattice,
} from '../src/lattice/algebra.js';
import {
  EffectLattice,
  effectValueFromTags,
  solveFixpoint,
  type EffectLatticeValue,
  type EffectTag,
} from '../src/lattice/analysis.js';
import { hasseReduction, hasseReductionPoset } from '../src/lattice/core.js';
import {
  meetMemoryClaims,
  memoryClaimLattice,
  type ClaimLatticeState,
} from '../src/memory/dah.js';
import {
  bottom,
  candidate,
  candidateLattice,
  eq,
  join,
  leq,
  meet,
  top,
  type Candidate,
  type Rewrite,
} from '../src/rsi/lattice.js';

interface LawTarget<T> {
  name: string;
  lattice: BridgedBoundedLattice<T>;
  samples: T[];
  ascend: (current: T) => T;
}

function assertLaws<T>(target: LawTarget<T>): void {
  const { lattice, samples, ascend } = target;
  const all = [lattice.bot(), lattice.top(), ...samples];
  for (const x of all) {
    expect(lattice.equals(lattice.join(x, x), x), `${target.name} join idem`).toBe(true);
    expect(lattice.equals(lattice.meet(x, x), x), `${target.name} meet idem`).toBe(true);
    expect(lattice.equals(lattice.join(x, lattice.bot()), x), `${target.name} join bot`).toBe(true);
    expect(lattice.equals(lattice.meet(x, lattice.top()), x), `${target.name} meet top`).toBe(true);
    expect(lattice.equals(lattice.join(x, lattice.top()), lattice.top()), `${target.name} join top`).toBe(true);
    expect(lattice.equals(lattice.meet(x, lattice.bot()), lattice.bot()), `${target.name} meet bot`).toBe(true);
    expect(lattice.leq(lattice.bot(), x), `${target.name} bot leq`).toBe(true);
    expect(lattice.leq(x, lattice.top()), `${target.name} leq top`).toBe(true);
    expect(lattice.leq(x, x), `${target.name} refl`).toBe(true);
    expect(lattice.equals(lattice.bottom(), lattice.bot()), `${target.name} bottom alias`).toBe(true);
    expect(lattice.isTop(lattice.top()), `${target.name} isTop`).toBe(true);
    for (const y of all) {
      expect(lattice.equals(lattice.join(x, y), lattice.join(y, x)), `${target.name} join comm`).toBe(true);
      expect(lattice.equals(lattice.meet(x, y), lattice.meet(y, x)), `${target.name} meet comm`).toBe(true);
      expect(lattice.equals(lattice.meet(x, lattice.join(x, y)), x), `${target.name} absorb meet-join`).toBe(true);
      expect(lattice.equals(lattice.join(x, lattice.meet(x, y)), x), `${target.name} absorb join-meet`).toBe(true);
      expect(lattice.leq(x, y) && lattice.leq(y, x), `${target.name} antisym`).toBe(lattice.equals(x, y));
      expect(lattice.leq(x, y), `${target.name} leq iff join`).toBe(lattice.equals(lattice.join(x, y), y));
      expect(lattice.leq(x, y), `${target.name} leq iff meet`).toBe(lattice.equals(lattice.meet(x, y), x));
      for (const z of all) {
        expect(
          lattice.equals(lattice.join(lattice.join(x, y), z), lattice.join(x, lattice.join(y, z))),
          `${target.name} join assoc`,
        ).toBe(true);
        expect(
          lattice.equals(lattice.meet(lattice.meet(x, y), z), lattice.meet(x, lattice.meet(y, z))),
          `${target.name} meet assoc`,
        ).toBe(true);
        if (lattice.leq(x, y) && lattice.leq(y, z)) {
          expect(lattice.leq(x, z), `${target.name} trans`).toBe(true);
        }
      }
    }
  }

  const start = lattice.bot();
  const fp = lattice.fix(start, ascend);
  expect(lattice.equals(ascend(fp), fp), `${target.name} fix fixed`).toBe(true);
  expect(lattice.leq(start, fp), `${target.name} fix above start`).toBe(true);
  expect(lattice.equals(lattice.fix(fp, ascend, 5), fp), `${target.name} fix stays`).toBe(true);

  let calls = 0;
  const counted = (current: T): T => {
    calls += 1;
    return ascend(current);
  };
  expect(lattice.equals(lattice.fix(start, counted, 0), start), `${target.name} fix bound 0`).toBe(true);
  expect(calls, `${target.name} fix bound 0 calls`).toBe(0);
  expect(lattice.equals(lattice.fix(start, ascend, 1), ascend(start)), `${target.name} fix bound 1`).toBe(true);
  expect(lattice.equals(ascend(start), fp), `${target.name} chain longer than 1`).toBe(false);
  calls = 0;
  lattice.fix(fp, counted, 8);
  expect(calls, `${target.name} fix stops on fixed point`).toBe(1);
}

function assertBridges<T>(lattice: BridgedBoundedLattice<T>, samples: T[], ascend: (current: T) => T): void {
  const semi = toJoinSemilattice(lattice);
  expect(lattice.equals(semi.bot(), lattice.bot())).toBe(true);
  expect(lattice.equals(semi.bottom(), lattice.bot())).toBe(true);
  expect(lattice.equals(semi.top(), lattice.top())).toBe(true);
  expect(semi.isTop(lattice.top())).toBe(true);
  expect(semi.isTop(lattice.bot())).toBe(lattice.equals(lattice.bot(), lattice.top()));
  for (const left of samples) {
    for (const right of samples) {
      expect(semi.leq(left, right)).toBe(lattice.leq(left, right));
      expect(semi.equals(left, right)).toBe(lattice.equals(left, right));
      expect(lattice.equals(semi.join(left, right), lattice.join(left, right))).toBe(true);
    }
  }

  const chain = [lattice.bot(), ascend(lattice.bot()), ascend(ascend(lattice.bot()))];
  const nodes = chain.map((_, index) => String(index));
  const edges: Array<[string, string]> = [];
  for (let i = 0; i < chain.length; i += 1) {
    for (let j = 0; j < chain.length; j += 1) {
      if (i !== j && semi.leq(chain[i]!, chain[j]!) && !semi.leq(chain[j]!, chain[i]!)) {
        edges.push([String(i), String(j)]);
      }
    }
  }
  const reduced = hasseReduction(nodes, edges);
  expect(reduced.nodes).toHaveLength(nodes.length);
  expect(reduced.removed).toBe(1);
  expect(hasseReductionPoset(chain, semi.leq).removed).toBe(1);

  const solved = solveFixpoint(['n'], semi, {}, () => samples[0] ?? lattice.bot());
  expect(solved.converged).toBe(true);
  expect(lattice.leq(lattice.bot(), solved.states.n!)).toBe(true);
  expect(lattice.equals(solved.states.n!, lattice.join(lattice.bot(), samples[0] ?? lattice.bot()))).toBe(true);

  const core = toCoreLattice(lattice);
  expect(lattice.equals(core.bottom, lattice.bot())).toBe(true);
  expect(lattice.equals(core.top, lattice.top())).toBe(true);
  for (const left of samples) {
    for (const right of samples) {
      expect(core.leq(left, right)).toBe(lattice.leq(left, right));
      expect(lattice.equals(core.join(left, right), lattice.join(left, right))).toBe(true);
      expect(lattice.equals(core.meet(left, right), lattice.meet(left, right))).toBe(true);
    }
  }
  const round = fromCoreLattice(core);
  expect(round.equals(round.bot(), lattice.bot())).toBe(true);
  expect(round.equals(round.top(), lattice.top())).toBe(true);
  expect(round.leq(samples[0]!, samples[1] ?? samples[0]!)).toBe(lattice.leq(samples[0]!, samples[1] ?? samples[0]!));
  expect(round.equals(round.join(samples[0]!, samples[1] ?? samples[0]!), lattice.join(samples[0]!, samples[1] ?? samples[0]!))).toBe(true);
  expect(round.equals(round.meet(samples[0]!, samples[1] ?? samples[0]!), lattice.meet(samples[0]!, samples[1] ?? samples[0]!))).toBe(true);
  expect(Object.isFrozen(round)).toBe(true);
}

function claim(slot: string, value: string): ClaimLatticeState {
  return { kind: 'value', claims: new Map([[slot, value]]) };
}

const effectChain: EffectTag[] = ['eval', 'exec', 'fs-write'];

function ascendEffects(current: EffectLatticeValue): EffectLatticeValue {
  if (current.kind === 'top') return current;
  const have = new Set(current.tags);
  const next = effectChain.find((tag) => !have.has(tag));
  return next ? EffectLattice.join(current, effectValueFromTags([next])) : current;
}

const memoryPieces = [claim('a', '1'), claim('b', '2'), claim('c', '3')];

function ascendMemory(current: ClaimLatticeState): ClaimLatticeState {
  if (current.kind === 'top') return current;
  for (const piece of memoryPieces) {
    if (!memoryClaimLattice.leq(piece, current)) return memoryClaimLattice.join(current, piece);
  }
  return current;
}

const candidateNames = ['p', 'q', 'r'];

function ascendCandidate(current: Candidate): Candidate {
  if (current.conflict) return current;
  for (const name of candidateNames) {
    if (!current.invariants.has(name)) return candidateLattice.join(current, bottom([name]));
  }
  return current;
}

const tileA: Rewrite = { id: 'a', target: 'tile', form: 'tiled', cost: 2, commutesWith: ['b'] };
const tileB: Rewrite = { id: 'b', target: 'tile', form: 'batched', cost: 3 };
const tileC: Rewrite = { id: 'c', target: 'tile', form: 'unrolled', cost: 4 };
const loopD: Rewrite = { id: 'd', target: 'loop', form: 'fused', cost: 1 };

const effectSamples: EffectLatticeValue[] = [
  effectValueFromTags(['untrusted']),
  effectValueFromTags(['exec']),
  effectValueFromTags(['secret', 'untrusted']),
  effectValueFromTags(['exec', 'network']),
  effectValueFromTags(['eval', 'exec', 'fs-write', 'network', 'secret']),
];

const memorySamples: ClaimLatticeState[] = [
  claim('runtime', 'node'),
  claim('runtime', 'deno'),
  claim('host', 'linux'),
  memoryClaimLattice.join(claim('runtime', 'node'), claim('host', 'linux')),
  memoryClaimLattice.join(claim('runtime', 'node'), claim('runtime', 'deno')),
];

const candidateSamples: Candidate[] = [
  bottom(['grid']),
  candidate(['grid'], [tileA]),
  candidate(['grid'], [tileB]),
  candidate(['grid'], [loopD]),
  candidate(['grid', 'layout'], [tileA, tileB]),
  candidate(['grid'], [tileA, tileC]),
  top('incompatible'),
];

describe('bounded lattice laws', () => {
  it('EffectLattice satisfies bounded-lattice, order, and fixpoint laws', () => {
    assertLaws({ name: 'EffectLattice', lattice: EffectLattice, samples: effectSamples, ascend: ascendEffects });
  });
  it('memoryClaimLattice satisfies bounded-lattice, order, and fixpoint laws', () => {
    assertLaws({ name: 'memoryClaimLattice', lattice: memoryClaimLattice, samples: memorySamples, ascend: ascendMemory });
  });
  it('candidateLattice satisfies bounded-lattice, order, and fixpoint laws', () => {
    assertLaws({ name: 'candidateLattice', lattice: candidateLattice, samples: candidateSamples, ascend: ascendCandidate });
  });

  it('EffectLattice bridges to JoinSemilattice, hasseReduction, solveFixpoint, and Lattice<T>', () => {
    assertBridges(EffectLattice, effectSamples, ascendEffects);
  });
  it('memoryClaimLattice bridges to JoinSemilattice, hasseReduction, solveFixpoint, and Lattice<T>', () => {
    assertBridges(memoryClaimLattice, memorySamples, ascendMemory);
  });
  it('candidateLattice bridges to JoinSemilattice, hasseReduction, solveFixpoint, and Lattice<T>', () => {
    assertBridges(candidateLattice, candidateSamples, ascendCandidate);
  });
});

describe('defineBoundedLattice', () => {
  const withLeq = defineBoundedLattice<number>({
    bot: () => 0,
    top: () => 7,
    join: (a, b) => a | b,
    meet: (a, b) => a & b,
    leq: (a, b) => (a & b) === a,
  });
  const withEquals = defineBoundedLattice<number>({
    bot: () => 0,
    top: () => 7,
    join: (a, b) => a | b,
    meet: (a, b) => a & b,
    equals: (a, b) => a === b,
  });

  it('derives leq from equals and equals from leq', () => {
    for (const lattice of [withLeq, withEquals]) {
      for (let x = 0; x <= 7; x += 1) {
        for (let y = 0; y <= 7; y += 1) {
          expect(lattice.leq(x, y)).toBe((x & y) === x);
          expect(lattice.equals(x, y)).toBe(x === y);
        }
      }
    }
    assertLaws({
      name: 'bitset',
      lattice: withEquals,
      samples: [1, 2, 3, 4, 5, 6],
      ascend: (current) => {
        for (let bit = 1; bit <= 4; bit <<= 1) {
          if ((current & bit) === 0) return current | bit;
        }
        return current;
      },
    });
  });

  it('rejects a spec with neither leq nor equals', () => {
    expect(() => defineBoundedLattice({
      bot: () => 0,
      top: () => 1,
      join: (a: number, b: number) => Math.max(a, b),
      meet: (a: number, b: number) => Math.min(a, b),
    })).toThrow(/leq or equals/);
  });

  it('round-trips a core Lattice<T> value layout', () => {
    const core: Lattice<number> = {
      bottom: 0,
      top: 7,
      leq: (a, b) => (a & b) === a,
      join: (a, b) => a | b,
      meet: (a, b) => a & b,
    };
    const bridged = fromCoreLattice(core);
    const back = toCoreLattice(bridged);
    expect(back.bottom).toBe(core.bottom);
    expect(back.top).toBe(core.top);
    expect(back.join(1, 2)).toBe(3);
    expect(back.meet(3, 1)).toBe(1);
    expect(back.leq(1, 3)).toBe(true);
    expect(back.leq(3, 1)).toBe(false);
    expect(bridged.fix(0, (current) => current | 1 | (current & 1 ? 2 : 0))).toBe(3);
  });
});

describe('subsystem conformance', () => {
  it('meets effect tags in canonical order and keeps bottom/equals', () => {
    const left = effectValueFromTags(['untrusted', 'secret', 'eval']);
    const right = effectValueFromTags(['network', 'eval', 'secret', 'fs-write']);
    expect(EffectLattice.meet(left, right)).toEqual({ kind: 'set', tags: ['eval', 'secret'] });
    expect(EffectLattice.equals(EffectLattice.meet(left, EffectLattice.top()), left)).toBe(true);
    expect(EffectLattice.equals(EffectLattice.meet(left, EffectLattice.bot()), EffectLattice.bot())).toBe(true);
    expect(EffectLattice.isTop(EffectLattice.top())).toBe(true);
    expect(EffectLattice.isTop(left)).toBe(false);
    expect(Object.isFrozen(EffectLattice)).toBe(true);
  });

  it('aligns memory claim meet with meetMemoryClaims without changing join/bot/top', () => {
    const node = claim('runtime', 'node');
    const host = claim('host', 'linux');
    const deno = claim('runtime', 'deno');
    expect(memoryClaimLattice.meet(node, host)).toEqual(meetMemoryClaims(node, host));
    expect(memoryClaimLattice.meet(node, deno)).toEqual(meetMemoryClaims(node, deno));
    expect(memoryClaimLattice.meet(node, memoryClaimLattice.top())).toEqual(node);
    expect(memoryClaimLattice.join(node, deno)).toEqual({ kind: 'top' });
    expect(memoryClaimLattice.bot()).toEqual({ kind: 'bot' });
    expect(memoryClaimLattice.top()).toEqual({ kind: 'top' });
    expect(memoryClaimLattice.isTop(memoryClaimLattice.top())).toBe(true);
    expect(memoryClaimLattice.isTop(node)).toBe(false);
    expect(Object.isFrozen(memoryClaimLattice)).toBe(true);
  });

  it('delegates candidateLattice to the existing free functions', () => {
    const values = [bottom(), ...candidateSamples, top()];
    for (const left of values) {
      expect(eq(candidateLattice.bot(), bottom())).toBe(true);
      expect(eq(candidateLattice.top(), top())).toBe(true);
      expect(candidateLattice.leq(left, top('other'))).toBe(true);
      for (const right of values) {
        expect(candidateLattice.leq(left, right)).toBe(leq(left, right));
        expect(candidateLattice.equals(left, right)).toBe(eq(left, right));
        expect(eq(candidateLattice.join(left, right), join(left, right))).toBe(true);
        expect(eq(candidateLattice.meet(left, right), meet(left, right))).toBe(true);
      }
    }
    expect(Object.isFrozen(candidateLattice)).toBe(true);
  });

  it('imports only the leaf lattice modules', async () => {
    const source = await readFile(new URL('../src/lattice/algebra.ts', import.meta.url), 'utf8');
    const specifiers = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]).sort();
    expect(specifiers).toEqual(['../core/primitives.js', './core.js']);
  });
});

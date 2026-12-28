import { describe, expect, it } from 'vitest';
import {
  closure,
  concepts,
  exploreAttributes,
  extent,
  fullContextCritic,
  intent,
  stemBase,
  type FormalContext,
} from '../src/rsi/fca.js';

const context: FormalContext = {
  objects: ['one', 'two', 'three'],
  attributes: ['a', 'b', 'c'],
  incidence: {
    one: ['a', 'b'],
    two: ['a', 'b'],
    three: ['a', 'c'],
  },
};

describe('Formal Concept Analysis', () => {
  it('enumerates concepts in lectic order using the declared attribute order', () => {
    expect(concepts(context)).toEqual([
      { intent: ['a'], extent: ['one', 'three', 'two'] },
      { intent: ['a', 'c'], extent: ['three'] },
      { intent: ['a', 'b'], extent: ['one', 'two'] },
      { intent: ['a', 'b', 'c'], extent: [] },
    ]);
    expect(extent(context, ['b'])).toEqual(['one', 'two']);
    expect(intent(context, ['one', 'two'])).toEqual(['a', 'b']);
    expect(closure(context, ['c'])).toEqual(['a', 'c']);
  });

  it('computes a sound and complete stem base on a known context', () => {
    const basis = stemBase(context);
    const holds = (implication: { premise: string[]; conclusion: string[] }, attrs: string[]) =>
      !implication.premise.every((attribute) => attrs.includes(attribute)) ||
      implication.conclusion.every((attribute) => attrs.includes(attribute));
    for (const implication of basis) {
      for (const object of context.objects) {
        expect(holds(implication, context.incidence[object] ?? [])).toBe(true);
      }
    }
    for (let mask = 0; mask < 1 << context.attributes.length; mask += 1) {
      const attrs = context.attributes.filter((_, index) => (mask & (1 << index)) !== 0);
      let derived = new Set(attrs);
      let changed = true;
      while (changed) {
        changed = false;
        for (const implication of basis) {
          if (implication.premise.every((attribute) => derived.has(attribute))) {
            for (const attribute of implication.conclusion) {
              if (!derived.has(attribute)) {
                derived.add(attribute);
                changed = true;
              }
            }
          }
        }
      }
      expect([...derived].sort()).toEqual(closure(context, attrs).sort());
    }
  });

  it('rejects contexts with more than sixteen attributes', () => {
    expect(() => concepts({
      objects: [],
      attributes: Array.from({ length: 17 }, (_, index) => `a${index}`),
      incidence: {},
    })).toThrow(/at most 16/);
  });

  it('explores attributes by accepting implications and adding a violating counterexample', () => {
    const initial: FormalContext = {
      objects: ['known', 'other'],
      attributes: ['a', 'b'],
      incidence: { known: ['a', 'b'], other: [] },
    };
    const result = exploreAttributes(initial, (implication) =>
      implication.premise.includes('a') && implication.conclusion.includes('b')
        ? { accept: false, counterexample: { object: 'counterexample', attributes: ['a'] } }
        : { accept: true },
    );
    expect(result.counterexamples).toBe(1);
    expect(result.context.objects).toContain('counterexample');
    expect(result.context.incidence.counterexample).toEqual(['a']);
    expect(fullContextCritic(result.context)({ premise: ['a'], conclusion: ['b'] })).toEqual({
      accept: false,
      counterexample: { object: 'counterexample', attributes: ['a'] },
    });
  });

  it('reports incomplete exploration when the step budget is exhausted', () => {
    const initial: FormalContext = {
      objects: ['known', 'other'],
      attributes: ['a', 'b'],
      incidence: { known: ['a', 'b'], other: [] },
    };
    const result = exploreAttributes(initial, () => ({ accept: true }), 1);
    expect(result.steps).toBe(1);
    expect(result.accepted).toHaveLength(1);
    expect(result.complete).toBe(false);
  });

  it('rejects counterexamples that do not violate the implication', () => {
    const initial: FormalContext = {
      objects: ['known'],
      attributes: ['a', 'b'],
      incidence: { known: ['a', 'b'] },
    };
    expect(() => exploreAttributes(initial, () => ({
      accept: false,
      counterexample: { object: 'invalid', attributes: ['a', 'b'] },
    }))).toThrow(/does not violate/);
  });
});

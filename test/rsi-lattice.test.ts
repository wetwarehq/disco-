import { describe, expect, it } from 'vitest';
import { validate } from '../src/ledger/git1.js';
import {
  admitCandidate, bottom, candidate, eq, join, joinBranches, leq, meet, recordJoinTrace,
  refineCoarseToFine, scoreLeq, top, type Rewrite, type ScoreVector,
} from '../src/rsi/index.js';
import { runLatticeRsi, SEED_URLS } from '../src/tools/recurse.js';

const a: Rewrite = { id: 'a', target: 'tile', form: 'tiled', cost: 2, commutesWith: ['b'] };
const b: Rewrite = { id: 'b', target: 'tile', form: 'batched', cost: 3 };
const c: Rewrite = { id: 'c', target: 'tile', form: 'unrolled', cost: 4 };
const d: Rewrite = { id: 'd', target: 'loop', form: 'fused', cost: 1 };
const origin = bottom(['grid']);
const branch = (rewrite: Rewrite) => candidate(['grid'], [rewrite]);
const score: ScoreVector = {
  passedChecks: new Set(['build', 'grid']),
  criticUtility: 1,
  killedMutants: new Set(['broken-grid']),
};
const tools = { z3Runner: () => undefined, egglogRunner: () => undefined };

describe('partial-program lattice', () => {
  it('obeys the lattice laws across empty, compatible, and conflicting candidates', () => {
    const values = [bottom(), origin, branch(a), branch(b), branch(c), branch(d),
      candidate(['grid', 'layout'], [a, b]), top('ignored')];
    for (const x of values) {
      expect(eq(join(x, x), x)).toBe(true);
      expect(eq(meet(x, x), x)).toBe(true);
      expect(eq(meet(x, top()), x)).toBe(true);
      expect(eq(meet(x, bottom()), bottom())).toBe(true);
      for (const y of values) {
        expect(eq(join(x, y), join(y, x))).toBe(true);
        expect(eq(meet(x, y), meet(y, x))).toBe(true);
        expect(eq(meet(x, join(x, y)), x)).toBe(true);
        expect(eq(join(x, meet(x, y)), x)).toBe(true);
        expect(leq(x, y)).toBe(eq(join(x, y), y));
        for (const z of values) {
          expect(eq(join(join(x, y), z), join(x, join(y, z)))).toBe(true);
          expect(eq(meet(meet(x, y), z), meet(x, meet(y, z)))).toBe(true);
          if (leq(x, y) && leq(y, z)) expect(leq(x, z)).toBe(true);
        }
      }
    }
    expect(join(branch(a), branch(b)).conflict).toBe(false);
    expect(join(branch(a), branch(c)).conflict).toBe(true);
    expect(join(branch(a), branch({ ...a, cost: 100 })).conflict).toBe(true);
    expect(eq(meet(join(branch(a), branch(d)), join(branch(a), branch(b))), branch(a))).toBe(true);
    expect(eq(joinBranches([]), bottom())).toBe(true);
  });

  it('admits monotone improvements but rejects a counterexample from any external score component', () => {
    const better = { ...score, criticUtility: 2, passedChecks: new Set([...score.passedChecks, 'lint']) };
    expect(scoreLeq(score, better)).toBe(true);
    expect(admitCandidate(origin, score, branch(a), better)).toBe(true);
    expect(admitCandidate(branch(a), better, origin, better)).toBe(false);
    expect(admitCandidate(origin, score, top(), better)).toBe(false);
    for (const worse of [
      { ...score, passedChecks: new Set(['build']) },
      { ...score, criticUtility: 0.99 },
      { ...score, criticUtility: NaN },
      { ...score, killedMutants: new Set<string>() },
    ]) {
      expect(admitCandidate(origin, score, branch(a), worse)).toBe(false);
    }
  });

  it('keeps a fine refinement only when its coarse projection still preserves the invariant', () => {
    expect(eq(refineCoarseToFine(origin, branch(a), () => new Set(['grid'])), branch(a))).toBe(true);
    expect(refineCoarseToFine(origin, branch(a), () => new Set())).toBe(origin);
    expect(refineCoarseToFine(branch(a), branch(c), () => new Set(['grid']))).toEqual(branch(a));
  });

  it('records deterministic, rank-valid joins independent of branch and score order', () => {
    const first = recordJoinTrace(undefined, origin, joinBranches([branch(a), branch(d)]), score);
    const reordered = recordJoinTrace(undefined, origin, joinBranches([branch(d), branch(a)]), {
      ...score, passedChecks: new Set(['grid', 'build']),
    });
    expect(first.root).toBe(reordered.root);
    expect(first.graph.edges.map(({ label }) => label)).toEqual(['join']);
    validate(first.graph);
    expect(() => recordJoinTrace(first.graph, origin, branch(a), score)).toThrow('trace tip');
  });
});

describe('lattice RSI', () => {
  it('joins asynchronous improvements, extracts equivalent forms, and stops at the fixed point', async () => {
    expect(SEED_URLS.agora).toContain('https://github.com/PrimeIntellect-ai/verifiers');
    const ab = join(branch(a), branch(b));
    const ad = join(branch(a), branch(d));
    const bd = join(branch(b), branch(d));
    const final = join(ab, branch(d));
    const domain = [origin, branch(a), branch(b), branch(d), ab, ad, bd, final, top()];
    const reference = { form: 'original', cost: 8 };
    const result = await runLatticeRsi({
      ...tools,
      initial: origin,
      domain,
      propose: (state) => [Promise.resolve(branch(a)), Promise.resolve(branch(b)),
        ...(state.rewrites.has('a') ? [Promise.resolve(branch(d))] : [])],
      benchmarks: new Map([['tile', {
        initialForms: [reference],
        rules: [{ rewriteId: 'a', from: reference, to: { form: a.form, cost: a.cost } },
          { rewriteId: 'b', from: reference, to: { form: b.form, cost: b.cost } }],
      }]]),
      critic: {
        namedMutants: score.killedMutants,
        evaluate: (_candidate, forms) => ({ ...score, criticUtility: 8 - forms.get('tile')!.costAfter! }),
      },
    });
    expect(result).toMatchObject({ status: 'fixed-point', iterations: 2 });
    expect(eq(result.candidate, final)).toBe(true);
    expect(result.extractions.get('tile')).toMatchObject({ bestForm: 'tiled', costAfter: 2 });
    expect(result.trace.graph.edges).toHaveLength(2);
    validate(result.trace.graph);
  });

  it('returns an empty trace at an immediate fixed point and refuses an unpinned baseline', async () => {
    const options = { ...tools, initial: origin, domain: [origin], propose: () => [] };
    const result = await runLatticeRsi({
      ...options, critic: { namedMutants: score.killedMutants, evaluate: () => score },
    });
    expect(result).toMatchObject({ status: 'fixed-point', iterations: 0, trace: { graph: { edges: [] } } });
    await expect(runLatticeRsi({
      ...options, critic: { namedMutants: new Set(['not-killed']), evaluate: () => score },
    })).resolves.toMatchObject({ status: 'rejected', reason: 'inadmissible', iterations: 0 });
  });

  it('refutes a check regression even if the critic reuses the original score set', async () => {
    const checks = new Set(score.passedChecks);
    const result = await runLatticeRsi({
      ...tools,
      initial: origin,
      domain: [origin, branch(a)],
      propose: () => [branch(a)],
      critic: {
        namedMutants: score.killedMutants,
        evaluate: (value) => {
          if (value.rewrites.size) checks.delete('grid');
          return { ...score, passedChecks: checks };
        },
      },
    });
    expect(result).toMatchObject({ status: 'rejected', reason: 'inadmissible', iterations: 0 });
    expect(result.trace.graph.edges).toEqual([]);
  });

  it('rejects a non-monotone transition before calling the critic and never traces a conflict', async () => {
    const base = {
      ...tools, initial: origin, domain: [origin, branch(a), branch(c), top()],
    };
    await expect(runLatticeRsi({
      ...base,
      propose: (value) => value.rewrites.size ? [] : [branch(a)],
      critic: { namedMutants: score.killedMutants, evaluate: () => { throw new Error('unexpected evaluation'); } },
    })).resolves.toMatchObject({ status: 'rejected', reason: 'non-monotone' });
    await expect(runLatticeRsi({
      ...base,
      propose: () => [branch(a), branch(c)],
      critic: { namedMutants: score.killedMutants, evaluate: () => score },
    })).resolves.toMatchObject({ status: 'rejected', reason: 'inadmissible', trace: { graph: { edges: [] } } });
  });
});

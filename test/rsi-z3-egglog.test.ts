import { describe, expect, it, vi } from 'vitest';
import { benchEgglog, bottom, buildJudgeSmt, judgeZ3, top, type ScoreVector } from '../src/rsi/index.js';

const lo = bottom();
const hi = bottom(['invariant']);
const conflict = top();
const domain = [lo, hi, conflict];
const empty = () => undefined;
const score: ScoreVector = {
  passedChecks: new Set(['passed']),
  criticUtility: -1.2e-7,
  killedMutants: new Set(['killed']),
};

describe('Z3 judge', () => {
  it('generates a finite counterexample query and invokes the supplied Z3 runner', () => {
    const input = {
      domain, images: [hi, hi, conflict],
      admission: { base: lo, next: hi, baseScore: score, nextScore: { ...score, criticUtility: 3e9 } },
    };
    const runner = vi.fn(() => 'unsat\n');
    const result = judgeZ3(input, runner);
    expect(result).toMatchObject({ backend: 'z3', ok: true });
    expect(runner).toHaveBeenCalledExactlyOnceWith(buildJudgeSmt(input));
    expect(result.smtSource).toContain('(=> (leq p q) (leq (step p) (step q)))');
    expect(result.smtSource).toContain('(= (join (join p q) r) (join p (join q r)))');
    expect(result.smtSource).toContain('(<= (- (/ 12.0 100000000.0)) 3000000000.0)');
    expect(result.smtSource).toMatch(/\(check-sat\)\n$/);
    expect(judgeZ3(input, () => 'sat').ok).toBe(false);
    expect(() => judgeZ3(input, () => 'unknown')).toThrow('unexpected z3 result');
  });

  it('falls back to exhaustive verification and rejects regressions and non-monotone maps', () => {
    expect(judgeZ3({ domain, images: domain }, empty)).toMatchObject({ backend: 'ts-fallback', ok: true });
    expect(judgeZ3({ domain, images: [hi, lo, conflict] }, empty)).toMatchObject({
      backend: 'ts-fallback', ok: false,
    });
    for (const [next, nextScore] of [
      [hi, { ...score, killedMutants: new Set<string>() }],
      [hi, { ...score, criticUtility: -1 }],
      [conflict, score],
    ] as const) {
      expect(judgeZ3({ domain, images: domain, admission: { base: lo, next, baseScore: score, nextScore } }, empty).ok)
        .toBe(false);
    }
  });

  it('rejects empty, ambiguous, or incomplete finite models', () => {
    expect(() => buildJudgeSmt({ domain: [], images: [] })).toThrow('nonempty domain');
    expect(() => buildJudgeSmt({ domain: [lo, lo], images: [lo, lo] })).toThrow('duplicate states');
    expect(() => buildJudgeSmt({ domain: [lo], images: [hi] })).toThrow('must be closed');
    const left = bottom(['left']);
    const right = bottom(['right']);
    expect(() => buildJudgeSmt({ domain: [left, right], images: [left, right] })).toThrow('must be closed');
  });
});

describe('egglog bench', () => {
  const seed = { form: 'original', cost: 5 };
  const middle = { form: 'partial', cost: 0.25 };
  const best = { form: 'complete', cost: 0.25 };
  const unconnected = { form: 'elsewhere', cost: 0 };
  const rules = [
    { from: middle, to: best }, { from: seed, to: middle }, { from: best, to: seed },
    { from: unconnected, to: seed },
  ];

  it('saturates reachable equalities and extracts the cheapest form with a stable tie-break', () => {
    const result = benchEgglog([seed], rules, { runner: empty });
    expect(result).toMatchObject({
      backend: 'ts-fallback', bestForm: 'complete', costBefore: 5, costAfter: 0.25, iterations: 3,
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.eggSource).toContain('(F1 :cost 2)');
    expect(result.eggSource).toContain('(rewrite (F2) (F1))');
    expect(result.eggSource).toContain('(run-schedule (saturate (run)))');
    expect(result.eggSource).toContain('(extract $seed3)');
    expect(benchEgglog([seed], [...rules].reverse(), { runner: empty }).eggSource).toBe(result.eggSource);
  });

  it('runs egglog and validates cost-order extraction from each initial form', () => {
    const runner = vi.fn(() => '(F1)\n(F1)\n');
    const result = benchEgglog([seed, middle], rules, { runner });
    expect(result).toMatchObject({ backend: 'egglog', bestForm: 'complete', costBefore: 0.25, costAfter: 0.25 });
    expect(runner).toHaveBeenCalledExactlyOnceWith(result.eggSource);
    expect(() => benchEgglog([seed], rules, { runner: () => 'not an extract' })).toThrow('unexpected egglog');
    expect(() => benchEgglog([seed], rules, { runner: () => '(F0)' })).toThrow('reachable minimum');
  });

  it('handles an empty seed set and rejects ambiguous or invalid costs', () => {
    const runner = vi.fn(empty);
    expect(benchEgglog([], rules, { runner })).toMatchObject({
      eggSource: '', bestForm: null, costBefore: null, costAfter: null, iterations: 0,
    });
    expect(runner).not.toHaveBeenCalled();
    expect(() => benchEgglog([seed, { ...seed, cost: 1 }], [], { runner })).toThrow('multiple costs');
    expect(() => benchEgglog([{ ...seed, cost: Infinity }], [], { runner })).toThrow('finite and nonnegative');
  });
});

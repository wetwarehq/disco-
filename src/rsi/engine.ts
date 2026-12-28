import { emptyGraph, root } from '../ledger/git1.js';
import { benchEgglog, type EgglogResult, type EgglogRunner, type EgglogRule, type Form } from './egglog-bench.js';
import { bottom, candidateKey, eq, join, type Candidate } from './lattice.js';
import { admitCandidate, containsAll, recordJoinTrace, type JoinTrace, type ScoreVector } from './order.js';
import { judgeZ3, type JudgeResult, type Z3Runner } from './z3-judge.js';

export function joinBranches(branches: Iterable<Candidate>): Candidate {
  let joined = bottom();
  for (const branch of branches) joined = join(joined, branch);
  return joined;
}

export function refineCoarseToFine(
  coarse: Candidate,
  fine: Candidate,
  project: (candidate: Candidate) => ReadonlySet<string>,
): Candidate {
  const joined = join(coarse, fine);
  return !joined.conflict && containsAll(project(joined), coarse.invariants) ? joined : coarse;
}

export interface RsiBenchmark {
  initialForms: readonly Form[];
  rules: readonly (EgglogRule & { rewriteId: string })[];
}

export interface RsiCritic {
  namedMutants: ReadonlySet<string>;
  evaluate: (candidate: Candidate, extractions: ReadonlyMap<string, EgglogResult>) => ScoreVector | Promise<ScoreVector>;
}

export interface RsiOptions {
  initial: Candidate;
  domain: readonly Candidate[];
  propose: (candidate: Candidate) => readonly (Candidate | Promise<Candidate>)[] | Promise<readonly (Candidate | Promise<Candidate>)[]>;
  benchmarks?: ReadonlyMap<string, RsiBenchmark>;
  critic: RsiCritic;
  z3Runner?: Z3Runner;
  egglogRunner?: EgglogRunner;
}

interface RsiState {
  candidate: Candidate;
  extractions: ReadonlyMap<string, EgglogResult>;
  iterations: number;
  trace: JoinTrace;
  judge: JudgeResult;
}

export type RsiResult = RsiState & (
  | { status: 'fixed-point' }
  | { status: 'rejected'; reason: 'non-monotone' | 'inadmissible' }
);

export async function runLatticeRsi(options: RsiOptions): Promise<RsiResult> {
  const { initial, domain, propose, critic, z3Runner, egglogRunner } = options;
  if (initial.conflict || !domain.some((state) => eq(state, initial))) {
    throw new Error('initial candidate must be a non-conflicting member of the domain');
  }
  const namedMutants = new Set(critic.namedMutants);
  const pinnedEvaluate = critic.evaluate.bind(critic);
  const evaluate = async (value: Candidate, forms: ReadonlyMap<string, EgglogResult>): Promise<ScoreVector> => {
    const score = await pinnedEvaluate(value, forms);
    return {
      passedChecks: new Set(score.passedChecks),
      criticUtility: score.criticUtility,
      killedMutants: new Set(score.killedMutants),
    };
  };
  const images = await Promise.all(domain.map(async (state) =>
    state.conflict ? state : joinBranches([state, ...await Promise.all(await propose(state))]),
  ));
  const transitions = new Map(domain.map((state, i) => [candidateKey(state), images[i]!]));
  const graph = emptyGraph();
  let trace = { graph, root: Buffer.from(root(graph)).toString('hex') };
  let judge = judgeZ3({ domain, images }, z3Runner);
  let candidate = initial;
  let extractions: ReadonlyMap<string, EgglogResult> = new Map();
  let iterations = 0;
  const state = () => ({ candidate, extractions, iterations, trace, judge });
  if (!judge.ok) return { ...state(), status: 'rejected', reason: 'non-monotone' };

  const extract = (value: Candidate) => new Map([...(options.benchmarks ?? [])].map(([target, benchmark]) => [
    target,
    benchEgglog(benchmark.initialForms, benchmark.rules.filter(({ rewriteId, to }) => {
      const rewrite = value.rewrites.get(rewriteId);
      return rewrite?.target === target && rewrite.form === to.form && rewrite.cost === to.cost;
    }), { runner: egglogRunner }),
  ]));
  extractions = extract(candidate);
  let score = await evaluate(candidate, extractions);
  if (!Number.isFinite(score.criticUtility) || !containsAll(score.killedMutants, namedMutants)) {
    return { ...state(), status: 'rejected', reason: 'inadmissible' };
  }

  while (true) {
    const next = transitions.get(candidateKey(candidate))!;
    if (eq(candidate, next)) return { ...state(), status: 'fixed-point' };
    if (next.conflict) {
      judge = judgeZ3({ domain, images, admission: { base: candidate, next, baseScore: score, nextScore: score } }, z3Runner);
      return { ...state(), status: 'rejected', reason: 'inadmissible' };
    }
    const nextExtractions = extract(next);
    const nextScore = await evaluate(next, nextExtractions);
    judge = judgeZ3({ domain, images, admission: { base: candidate, next, baseScore: score, nextScore } }, z3Runner);
    if (!judge.ok || !admitCandidate(candidate, score, next, nextScore)) {
      return { ...state(), status: 'rejected', reason: 'inadmissible' };
    }
    trace = recordJoinTrace(trace.graph, candidate, next, nextScore);
    candidate = next;
    score = nextScore;
    extractions = nextExtractions;
    iterations++;
  }
}

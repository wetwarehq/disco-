import { spawnSync } from 'node:child_process';
import { candidateKey, join, leq, meet, type Candidate } from './lattice.js';
import { admitCandidate, containsAll, type ScoreVector } from './order.js';

export interface ScoredJoin {
  base: Candidate;
  baseScore: ScoreVector;
  next: Candidate;
  nextScore: ScoreVector;
}

export interface JudgeInput {
  domain: readonly Candidate[];
  images: readonly Candidate[];
  admission?: ScoredJoin;
}

export type Z3Runner = (source: string) => string | undefined;

export interface JudgeResult {
  backend: 'z3' | 'ts-fallback';
  ok: boolean;
  smtSource: string;
}

function z3(source: string): string | undefined {
  const result = spawnSync('z3', ['-smt2', '-in'], { input: source, encoding: 'utf8', timeout: 30_000 });
  if (result.error && 'code' in result.error && result.error.code === 'ENOENT') return undefined;
  if (result.error || result.status !== 0) {
    throw new Error('z3 failed', { cause: result.error ?? result.stderr.trim() });
  }
  return result.stdout;
}

function model({ domain, images }: JudgeInput) {
  if (!domain.length || images.length !== domain.length) throw new Error('expected a nonempty domain and one image per state');
  const indices = new Map(domain.map((state, i) => [candidateKey(state), i]));
  if (indices.size !== domain.length) throw new Error('domain contains duplicate states');
  const index = (state: Candidate) => indices.get(candidateKey(state)) ?? -1;
  const pairs = <T>(fn: (a: Candidate, b: Candidate) => T) => domain.map((a) => domain.map((b) => fn(a, b)));
  const joins = pairs((a, b) => index(join(a, b)));
  const meets = pairs((a, b) => index(meet(a, b)));
  const step = images.map(index);
  if ([...joins.flat(), ...meets.flat(), ...step].includes(-1)) {
    throw new Error('domain must be closed under join, meet, and the supplied step');
  }
  return { joins, step, order: pairs(leq) };
}

function real(value: number): string {
  const [mantissa, exponent = '0'] = Math.abs(value).toString().split('e');
  const [whole, fraction = ''] = mantissa!.split('.');
  const digits = (whole + fraction).replace(/^0+(?=\d)/, '');
  const shift = Number(exponent) - fraction.length;
  const unsigned = shift < 0 ? `(/ ${digits}.0 1${'0'.repeat(-shift)}.0)` : `${digits}${'0'.repeat(shift)}.0`;
  return value < 0 ? `(- ${unsigned})` : unsigned;
}

function admissionFormula(admission: ScoredJoin | undefined): string {
  if (!admission) return 'true';
  const { base, baseScore, next, nextScore } = admission;
  if (!Number.isFinite(baseScore.criticUtility) || !Number.isFinite(nextScore.criticUtility)) return 'false';
  return `(and ${!next.conflict} ${leq(base, next)} ${containsAll(nextScore.passedChecks, baseScore.passedChecks)} ${containsAll(nextScore.killedMutants, baseScore.killedMutants)} (<= ${real(baseScore.criticUtility)} ${real(nextScore.criticUtility)}))`;
}

function table(name: string, sort: 'Bool' | 'Int', rows: readonly (readonly (number | boolean)[])[]): string {
  const lookup = (key: string, values: readonly (string | number | boolean)[]): string =>
    values.slice(0, -1).reduceRight<string>(
      (rest, value, i) => `(ite (= ${key} ${i}) ${value} ${rest})`, String(values.at(-1)),
    );
  return `(define-fun ${name} ((x Int) (y Int)) ${sort} ${lookup('x', rows.map((row) => lookup('y', row)))})`;
}

function encode({ joins, step, order }: ReturnType<typeof model>, admission?: ScoredJoin): string {
  return [
    '(set-logic QF_LIRA)',
    ...['p', 'q', 'r'].flatMap((key) => [
      `(declare-const ${key} Int)`,
      `(assert (and (<= 0 ${key}) (< ${key} ${step.length})))`,
    ]),
    table('leq', 'Bool', order),
    table('join', 'Int', joins),
    `(define-fun step ((x Int)) Int ${step.slice(0, -1).reduceRight<string>(
      (rest, value, i) => `(ite (= x ${i}) ${value} ${rest})`, String(step.at(-1)),
    )})`,
    '(assert (not (and',
    '  (=> (leq p q) (leq (step p) (step q)))',
    '  (= (join p p) p)',
    '  (= (join p q) (join q p))',
    '  (= (join (join p q) r) (join p (join q r)))',
    `  ${admissionFormula(admission)})))`,
    '(check-sat)',
    '',
  ].join('\n');
}

export function buildJudgeSmt(input: JudgeInput): string {
  return encode(model(input), input.admission);
}

function verify({ joins, step, order }: ReturnType<typeof model>, admission?: ScoredJoin): boolean {
  if (admission && !admitCandidate(admission.base, admission.baseScore, admission.next, admission.nextScore)) return false;
  for (const p of step.keys()) {
    if (joins[p]![p] !== p) return false;
    for (const q of step.keys()) {
      if (order[p]![q] && !order[step[p]!]![step[q]!]) return false;
      if (joins[p]![q] !== joins[q]![p]) return false;
      for (const r of step.keys()) {
        if (joins[joins[p]![q]!]![r] !== joins[p]![joins[q]![r]!]) return false;
      }
    }
  }
  return true;
}

export function judgeZ3(input: JudgeInput, runner: Z3Runner = z3): JudgeResult {
  const data = model(input);
  const smtSource = encode(data, input.admission);
  const answer = runner(smtSource)?.trim();
  if (answer === undefined) return { backend: 'ts-fallback', ok: verify(data, input.admission), smtSource };
  if (answer !== 'sat' && answer !== 'unsat') throw new Error(`unexpected z3 result: ${answer}`);
  return { backend: 'z3', ok: answer === 'unsat', smtSource };
}

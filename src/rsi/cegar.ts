import { type AbstractionConfig, type AbstractionLoss, COARSE_ABSTRACTION, computeAbstractionLoss, refineAbstraction } from '../lattice/abstraction.js';
import { analyzeModule, symbolScopeOracle, type LatticeAnalysis, type TaintFinding } from '../lattice/analysis.js';
import type { ModuleOp } from '../lattice/ir.js';
import { emptyGraph, root } from '../ledger/git1.js';
import { candidate, type Candidate } from './lattice.js';
import { admitCandidate, recordJoinTrace, type ScoreVector } from './order.js';
import { exploreAttributes, fullContextCritic, latticeFcaContext, type Implication } from './fca.js';

export interface CegarResult {
  status: 'converged' | 'max-rounds' | 'unsound' | 'inadmissible';
  rounds: number;
  abstraction: AbstractionConfig;
  coarse: LatticeAnalysis;
  analysis: LatticeAnalysis;
  loss: AbstractionLoss;
  real: TaintFinding[];
  spurious: TaintFinding[];
  traceRoot: string;
  implications: Implication[];
  fcaComplete: boolean;
}

type Oracle = (module: ModuleOp, finding: TaintFinding) => 'real' | 'spurious' | 'unknown';

function findingKey(finding: TaintFinding): string {
  return `${finding.file}::${finding.rule}`;
}

function coexistenceFindings(analysis: LatticeAnalysis): TaintFinding[] {
  return analysis.taintFindings.filter(
    (finding) => finding.rule === 'untrusted-to-exec' || finding.rule === 'secret-near-exec',
  );
}

function buildLoss(
  coarse: LatticeAnalysis,
  analysis: LatticeAnalysis,
  real: readonly TaintFinding[],
  spurious: readonly TaintFinding[],
  unknown: readonly TaintFinding[],
): AbstractionLoss {
  const flaggedFiles = new Set(coexistenceFindings(coarse).map((finding) => finding.file));
  const scoped = new Set(analysis.refinement.symbolScopedFiles);
  const current = new Set(analysis.taintFindings.map(findingKey));
  const remainingSpurious = spurious.filter((finding) => current.has(findingKey(finding)));
  const remainingUnknownFiles = new Set(
    unknown.filter((finding) => current.has(findingKey(finding))).map((finding) => finding.file),
  );
  return computeAbstractionLoss({
    real: new Set(real.map(findingKey)).size,
    spurious: new Set(remainingSpurious.map(findingKey)).size,
    coarseFiles: [...flaggedFiles].filter((file) => remainingUnknownFiles.has(file) && !scoped.has(file)).length,
    totalFlaggedFiles: flaggedFiles.size,
  });
}

function makeScore(
  loss: AbstractionLoss,
  real: readonly TaintFinding[],
  spurious: readonly TaintFinding[],
  analysis: LatticeAnalysis,
): ScoreVector {
  const current = new Set(analysis.taintFindings.map(findingKey));
  return {
    passedChecks: new Set(real.map(findingKey)),
    criticUtility: -loss.loss,
    killedMutants: new Set(spurious.filter((finding) => !current.has(findingKey(finding))).map(findingKey)),
  };
}

function sortFindings(findings: Iterable<TaintFinding>): TaintFinding[] {
  return [...new Map([...findings].map((finding) => [findingKey(finding), finding])).values()]
    .sort((a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule));
}

export async function runCegarLoop(opts: {
  module: ModuleOp;
  abstraction?: AbstractionConfig;
  maxRounds?: number;
  maxFcaSteps?: number;
  oracle?: Oracle;
}): Promise<CegarResult> {
  const coarse = analyzeModule(opts.module, COARSE_ABSTRACTION);
  const oracle = opts.oracle ?? symbolScopeOracle;
  const maxRounds = opts.maxRounds ?? 4;
  let abstraction: AbstractionConfig = {
    generation: opts.abstraction?.generation ?? COARSE_ABSTRACTION.generation,
    symbolScopedFiles: [...new Set(opts.abstraction?.symbolScopedFiles ?? [])].sort(),
  };
  let analysis = analyzeModule(opts.module, abstraction);
  let currentCandidate: Candidate = candidate(abstraction.symbolScopedFiles.map((file) => `refine:${file}`), []);
  let traceGraph = emptyGraph();
  let traceRoot = Buffer.from(root(traceGraph)).toString('hex');
  let real: TaintFinding[] = [];
  let spurious: TaintFinding[] = [];
  let unknown: TaintFinding[] = [];
  let status: CegarResult['status'] = 'max-rounds';
  let rounds = 0;

  for (let round = 0; round < maxRounds; round += 1) {
    rounds += 1;
    analysis = analyzeModule(opts.module, abstraction);
    const scoped = new Set(analysis.refinement.symbolScopedFiles);
    const newlyReal: TaintFinding[] = [];
    const newlySpurious: TaintFinding[] = [];
    const newlyUnknown: TaintFinding[] = [];
    const known = new Set([...real, ...spurious, ...unknown].map(findingKey));
    for (const finding of coexistenceFindings(analysis)) {
      if (scoped.has(finding.file)) {
        newlyReal.push(finding);
        continue;
      }
      if (known.has(findingKey(finding))) continue;
      const decision = oracle(opts.module, finding);
      if (decision === 'real') newlyReal.push(finding);
      if (decision === 'spurious') newlySpurious.push(finding);
      if (decision === 'unknown') newlyUnknown.push(finding);
    }
    real = sortFindings([...real, ...newlyReal]);
    spurious = sortFindings([...spurious, ...newlySpurious]);
    unknown = sortFindings([...unknown, ...newlyUnknown]);
    const loss = buildLoss(coarse, analysis, real, spurious, unknown);

    if (newlySpurious.length === 0) {
      status = 'converged';
      break;
    }

    const nextAbstraction = refineAbstraction(abstraction, newlySpurious.map((finding) => finding.file));
    const nextAnalysis = analyzeModule(opts.module, nextAbstraction);
    const previousKeys = new Set(analysis.taintFindings.map(findingKey));
    const nextKeys = new Set(nextAnalysis.taintFindings.map(findingKey));
    const refinedFiles = new Set(newlySpurious.map((finding) => finding.file));
    const subsetPreserved = [...nextKeys].every((key) => previousKeys.has(key));
    const highFindingsPreserved = analysis.taintFindings
      .filter((finding) => finding.severity === 'high' && !refinedFiles.has(finding.file))
      .every((finding) => nextKeys.has(findingKey(finding)));
    if (!subsetPreserved || !highFindingsPreserved) {
      status = 'unsound';
      break;
    }

    const nextLoss = buildLoss(coarse, nextAnalysis, real, spurious, unknown);
    const nextCandidate = candidate(nextAbstraction.symbolScopedFiles.map((file) => `refine:${file}`), []);
    const currentScore = makeScore(loss, real, spurious, analysis);
    const nextScore = makeScore(nextLoss, real, spurious, nextAnalysis);
    if (!admitCandidate(currentCandidate, currentScore, nextCandidate, nextScore)) {
      status = 'inadmissible';
      break;
    }
    const trace = recordJoinTrace(traceGraph, currentCandidate, nextCandidate, nextScore);
    traceGraph = trace.graph;
    traceRoot = trace.root;
    abstraction = nextAbstraction;
    analysis = nextAnalysis;
    currentCandidate = nextCandidate;
  }

  const flagged = [...new Set(coexistenceFindings(coarse).map((finding) => finding.file))].sort();
  const flaggedContext = latticeFcaContext(opts.module, coarse, analysis, flagged);
  const allFiles = opts.module.files.filter((file) => !file.path.startsWith('test/') && !file.path.endsWith('.test.ts')).map((file) => file.path);
  const fullContext = latticeFcaContext(opts.module, coarse, analysis, allFiles);
  const fca = exploreAttributes(flaggedContext, fullContextCritic(fullContext), opts.maxFcaSteps ?? 32);

  return {
    status,
    rounds,
    abstraction,
    coarse,
    analysis,
    loss: buildLoss(coarse, analysis, real, spurious, unknown),
    real,
    spurious,
    traceRoot,
    implications: fca.complete ? fca.implications : fca.accepted,
    fcaComplete: fca.complete,
  };
}

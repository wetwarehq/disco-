/**
 * ASI/0 — fail-closed automerge gate.
 * Pure join-semilattice: no I/O, no repository imports.
 */

export const ASI_PROTOCOL = 'ASI/0' as const;

export type AutomergeReason =
  | 'typecheck-failed'
  | 'tests-failed'
  | 'new-cycles'
  | 'new-taint-findings'
  | 'invalid-metric';

export interface AutomergeGateInput {
  readonly typecheck: boolean;
  readonly tests: boolean;
  readonly newCycles: number;
  readonly newTaintFindings: number;
}

export interface AutomergeDecision {
  readonly protocol: typeof ASI_PROTOCOL;
  readonly approved: boolean;
  readonly reasons: readonly AutomergeReason[];
}

export const AUTOMERGE_REASON_ORDER: readonly AutomergeReason[] = [
  'typecheck-failed',
  'tests-failed',
  'new-cycles',
  'new-taint-findings',
  'invalid-metric',
];

/** Identity element of the failure-accumulating join-semilattice. */
export const AUTOMERGE_GATE_BOTTOM: AutomergeGateInput = {
  typecheck: true,
  tests: true,
  newCycles: 0,
  newTaintFindings: 0,
};

function isNonNegativeSafeInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function evaluateAutomergeGate(input: AutomergeGateInput): AutomergeDecision {
  const reasons: AutomergeReason[] = [];
  if (!input.typecheck) reasons.push('typecheck-failed');
  if (!input.tests) reasons.push('tests-failed');
  const cyclesValid = isNonNegativeSafeInt(input.newCycles);
  const taintValid = isNonNegativeSafeInt(input.newTaintFindings);
  if (cyclesValid && input.newCycles !== 0) reasons.push('new-cycles');
  if (taintValid && input.newTaintFindings !== 0) reasons.push('new-taint-findings');
  if (!cyclesValid || !taintValid) reasons.push('invalid-metric');
  return {
    protocol: ASI_PROTOCOL,
    approved: reasons.length === 0,
    reasons,
  };
}

export function canAutomerge(input: AutomergeGateInput): boolean {
  return evaluateAutomergeGate(input).approved;
}

function joinMetric(left: number, right: number): number {
  if (isNonNegativeSafeInt(left) && isNonNegativeSafeInt(right)) return Math.max(left, right);
  return Number.NaN;
}

export function joinAutomergeGateInputs(a: AutomergeGateInput, b: AutomergeGateInput): AutomergeGateInput {
  return {
    typecheck: a.typecheck && b.typecheck,
    tests: a.tests && b.tests,
    newCycles: joinMetric(a.newCycles, b.newCycles),
    newTaintFindings: joinMetric(a.newTaintFindings, b.newTaintFindings),
  };
}

export function joinAutomergeDecisions(a: AutomergeDecision, b: AutomergeDecision): AutomergeDecision {
  const present = new Set<AutomergeReason>([...a.reasons, ...b.reasons]);
  const reasons = AUTOMERGE_REASON_ORDER.filter((reason) => present.has(reason));
  return {
    protocol: ASI_PROTOCOL,
    approved: a.approved && b.approved && reasons.length === 0,
    reasons,
  };
}

export function formatAutomergeDecision(decision: AutomergeDecision): string {
  if (decision.approved) return 'ASI/0 automerge: APPROVED';
  return `ASI/0 automerge: BLOCKED (${decision.reasons.join(', ')})`;
}

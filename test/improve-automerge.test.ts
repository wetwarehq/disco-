import { describe, expect, it } from 'vitest';
import {
  ASI_PROTOCOL,
  AUTOMERGE_GATE_BOTTOM,
  AUTOMERGE_REASON_ORDER,
  canAutomerge,
  evaluateAutomergeGate,
  formatAutomergeDecision,
  joinAutomergeDecisions,
  joinAutomergeGateInputs,
  type AutomergeDecision,
  type AutomergeGateInput,
  type AutomergeReason,
} from '../src/improve/automerge.js';
import { evaluateImproveAutomerge } from '../src/tools/improve.js';
import type { LatticeDiff } from '../src/lattice/analysis.js';

const approved: AutomergeGateInput = {
  typecheck: true,
  tests: true,
  newCycles: 0,
  newTaintFindings: 0,
};

function gate(partial: Partial<AutomergeGateInput>): AutomergeGateInput {
  return { ...approved, ...partial };
}

function sameGate(left: AutomergeGateInput, right: AutomergeGateInput): boolean {
  return left.typecheck === right.typecheck
    && left.tests === right.tests
    && Object.is(left.newCycles, right.newCycles)
    && Object.is(left.newTaintFindings, right.newTaintFindings);
}

function expectBlocked(input: AutomergeGateInput, reasons: readonly AutomergeReason[]): void {
  const decision = evaluateAutomergeGate(input);
  expect(decision).toEqual({ protocol: ASI_PROTOCOL, approved: false, reasons });
  expect(canAutomerge(input)).toBe(false);
}

describe('ASI/0 automerge gate', () => {
  it('approves only the zero-failure input', () => {
    const decision = evaluateAutomergeGate(approved);
    expect(decision).toEqual({ protocol: 'ASI/0', approved: true, reasons: [] });
    expect(canAutomerge(approved)).toBe(true);
    expect(formatAutomergeDecision(decision)).toBe('ASI/0 automerge: APPROVED');
    expect(AUTOMERGE_GATE_BOTTOM).toEqual(approved);
  });

  it('rejects each single failing condition', () => {
    expectBlocked(gate({ typecheck: false }), ['typecheck-failed']);
    expectBlocked(gate({ tests: false }), ['tests-failed']);
    expectBlocked(gate({ newCycles: 1 }), ['new-cycles']);
    expectBlocked(gate({ newTaintFindings: 2 }), ['new-taint-findings']);
  });

  it('lists combined failures in canonical order', () => {
    const input = gate({
      typecheck: false,
      tests: false,
      newCycles: 1,
      newTaintFindings: 2,
    });
    const reasons: AutomergeReason[] = [
      'typecheck-failed',
      'tests-failed',
      'new-cycles',
      'new-taint-findings',
    ];
    const decision = evaluateAutomergeGate(input);
    expect(decision.reasons).toEqual(reasons);
    expect(decision.reasons).toEqual(
      AUTOMERGE_REASON_ORDER.filter((reason) => reason !== 'invalid-metric'),
    );
    expect(formatAutomergeDecision(decision)).toBe(
      'ASI/0 automerge: BLOCKED (typecheck-failed, tests-failed, new-cycles, new-taint-findings)',
    );
    expect(canAutomerge(input)).toBe(false);
  });

  it('fail-closes on invalid metrics and dedupes invalid-metric', () => {
    const invalid = [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
    for (const value of invalid) {
      expectBlocked(gate({ newCycles: value }), ['invalid-metric']);
      expectBlocked(gate({ newTaintFindings: value }), ['invalid-metric']);
      const both = evaluateAutomergeGate(gate({ newCycles: value, newTaintFindings: value }));
      expect(both.approved).toBe(false);
      expect(both.reasons).toEqual(['invalid-metric']);
    }
    expectBlocked(gate({ newCycles: -1, newTaintFindings: 2 }), [
      'new-taint-findings',
      'invalid-metric',
    ]);
    expectBlocked(
      gate({ typecheck: false, tests: false, newCycles: Number.NaN, newTaintFindings: 1 }),
      ['typecheck-failed', 'tests-failed', 'new-taint-findings', 'invalid-metric'],
    );
  });
});

describe('ASI/0 join-semilattice', () => {
  const carrier: AutomergeGateInput[] = [
    AUTOMERGE_GATE_BOTTOM,
    gate({ typecheck: false }),
    gate({ tests: false }),
    gate({ typecheck: false, tests: false }),
    gate({ newCycles: 1 }),
    gate({ newCycles: 4, newTaintFindings: 2 }),
    gate({ typecheck: false, tests: true, newCycles: 3, newTaintFindings: 1 }),
    gate({ newCycles: Number.NaN }),
    gate({ newTaintFindings: Number.NaN, tests: false }),
    gate({ typecheck: false, newCycles: Number.NaN, newTaintFindings: Number.NaN }),
    gate({ newCycles: 7, newTaintFindings: Number.NaN }),
  ];

  const projected: AutomergeGateInput[] = [
    gate({ newCycles: -1 }),
    gate({ newTaintFindings: 0.5 }),
    gate({ newCycles: Number.POSITIVE_INFINITY, newTaintFindings: -1 }),
    gate({ typecheck: false, newCycles: Number.NaN, tests: false }),
  ];

  it('has bottom as identity on the carrier', () => {
    for (const input of carrier) {
      expect(sameGate(joinAutomergeGateInputs(input, AUTOMERGE_GATE_BOTTOM), input)).toBe(true);
      expect(sameGate(joinAutomergeGateInputs(AUTOMERGE_GATE_BOTTOM, input), input)).toBe(true);
    }
  });

  it('is idempotent, commutative, and associative on valid and invalid carrier inputs', () => {
    for (const left of carrier) {
      expect(sameGate(joinAutomergeGateInputs(left, left), left)).toBe(true);
      for (const right of carrier) {
        expect(sameGate(
          joinAutomergeGateInputs(left, right),
          joinAutomergeGateInputs(right, left),
        )).toBe(true);
        for (const third of carrier) {
          expect(sameGate(
            joinAutomergeGateInputs(joinAutomergeGateInputs(left, right), third),
            joinAutomergeGateInputs(left, joinAutomergeGateInputs(right, third)),
          )).toBe(true);
        }
      }
    }
  });

  it('projects non-canonical invalid metrics to NaN and keeps the laws there', () => {
    for (const input of projected) {
      const normalized = joinAutomergeGateInputs(input, AUTOMERGE_GATE_BOTTOM);
      expect(Number.isNaN(normalized.newCycles) || Number.isSafeInteger(input.newCycles)).toBe(true);
      if (!Number.isSafeInteger(input.newCycles) || input.newCycles < 0) {
        expect(Number.isNaN(normalized.newCycles)).toBe(true);
      }
      expect(sameGate(joinAutomergeGateInputs(normalized, normalized), normalized)).toBe(true);
      expect(sameGate(joinAutomergeGateInputs(normalized, AUTOMERGE_GATE_BOTTOM), normalized)).toBe(true);
    }
    const absorbed = joinAutomergeGateInputs(gate({ newCycles: -1 }), gate({ newCycles: 3 }));
    expect(Number.isNaN(absorbed.newCycles)).toBe(true);
  });

  it('is monotone with respect to approval', () => {
    const samples = [...carrier, ...projected];
    for (const left of samples) {
      for (const right of samples) {
        expect(canAutomerge(joinAutomergeGateInputs(left, right))).toBe(
          canAutomerge(left) && canAutomerge(right),
        );
      }
    }
  });

  it('preserves evaluation homomorphism when a positive count is not absorbed by an invalid sibling', () => {
    const samples = [...carrier, ...projected];
    for (const left of samples) {
      for (const right of samples) {
        if (sameMetricAbsorbsPositive(left.newCycles, right.newCycles)) continue;
        if (sameMetricAbsorbsPositive(left.newTaintFindings, right.newTaintFindings)) continue;
        expect(evaluateAutomergeGate(joinAutomergeGateInputs(left, right))).toEqual(
          joinAutomergeDecisions(evaluateAutomergeGate(left), evaluateAutomergeGate(right)),
        );
      }
    }
  });

  it('joins decisions by canonical reason union and fail-closed approval', () => {
    const blocked = evaluateAutomergeGate(gate({ typecheck: false, newCycles: 2 }));
    const tainted = evaluateAutomergeGate(gate({ tests: false, newTaintFindings: 1 }));
    const joined = joinAutomergeDecisions(blocked, tainted);
    expect(joined).toEqual({
      protocol: 'ASI/0',
      approved: false,
      reasons: ['typecheck-failed', 'tests-failed', 'new-cycles', 'new-taint-findings'],
    } satisfies AutomergeDecision);
    const ok = evaluateAutomergeGate(approved);
    expect(joinAutomergeDecisions(ok, ok)).toEqual(ok);
  });
});

function sameMetricAbsorbsPositive(left: number, right: number): boolean {
  const leftPositive = Number.isSafeInteger(left) && left > 0;
  const rightPositive = Number.isSafeInteger(right) && right > 0;
  const leftInvalid = !Number.isSafeInteger(left) || left < 0;
  const rightInvalid = !Number.isSafeInteger(right) || right < 0;
  return (leftPositive && rightInvalid) || (rightPositive && leftInvalid);
}

describe('evaluateImproveAutomerge', () => {
  function diff(cycles: number, taint: number): Pick<LatticeDiff, 'newCycles' | 'newTaintFindings'> {
    return {
      newCycles: Array.from({ length: cycles }, () => ['a.ts', 'b.ts']),
      newTaintFindings: Array.from({ length: taint }, () => ({
        file: 'src/x.ts',
        severity: 'high' as const,
        rule: 'secret',
        tags: ['secret' as const],
        detail: 'test',
      })),
    };
  }

  it('approves an empty lattice diff when both checks pass', () => {
    expect(evaluateImproveAutomerge(diff(0, 0), { typecheck: true, tests: true })).toEqual({
      protocol: 'ASI/0',
      approved: true,
      reasons: [],
    });
  });

  it('blocks on new cycles, new taint findings, or failed checks', () => {
    expect(evaluateImproveAutomerge(diff(1, 0), { typecheck: true, tests: true }).reasons).toEqual([
      'new-cycles',
    ]);
    expect(evaluateImproveAutomerge(diff(0, 2), { typecheck: true, tests: true }).reasons).toEqual([
      'new-taint-findings',
    ]);
    expect(evaluateImproveAutomerge(diff(0, 0), { typecheck: false, tests: true }).reasons).toEqual([
      'typecheck-failed',
    ]);
    expect(evaluateImproveAutomerge(diff(0, 0), { typecheck: true, tests: false }).reasons).toEqual([
      'tests-failed',
    ]);
    expect(evaluateImproveAutomerge(diff(1, 1), { typecheck: false, tests: false })).toEqual({
      protocol: 'ASI/0',
      approved: false,
      reasons: ['typecheck-failed', 'tests-failed', 'new-cycles', 'new-taint-findings'],
    });
  });
});

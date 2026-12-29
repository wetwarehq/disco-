export type Completeness = 'complete' | 'truncated' | 'unknown';

export interface LatticeValue<T> {
  value: T;
  support: number;
  completeness: Completeness;
  provenance: string[];
}

export interface JoinSemilattice<T> {
  bot(): T;
  top(): T;
  isTop(a: T): boolean;
  leq(a: T, b: T): boolean;
  join(a: T, b: T): T;
}

export type AutonomyMode = 'off' | 'shadow' | 'probe' | 'live';

export interface GatePolicy {
  mode: AutonomyMode;
  minSupport: number;
  maxLoss: number;
  requireComplete: boolean;
}

export interface GateDecision {
  allowed: boolean;
  mode: AutonomyMode;
  reason: string;
  support: number;
  completeness: Completeness;
  loss?: number;
}

export interface Pin<T> {
  id: string;
  source: 'human' | 'system';
  description: string;
  check: (candidate: T) => boolean;
}

export function evaluateGate<T>(
  input: LatticeValue<T>,
  policy: GatePolicy,
  opts?: { loss?: number; pins?: Pin<T>[] },
): GateDecision {
  const { mode } = policy;
  const { support, completeness } = input;
  const loss = opts?.loss;
  const decision = (reason: string, allowed = false): GateDecision => ({
    allowed,
    mode,
    reason,
    support,
    completeness,
    ...(loss === undefined ? {} : { loss }),
  });
  if (mode === 'off') return decision('off');
  for (const pin of opts?.pins ?? []) {
    try {
      if (pin.check(input.value)) continue;
    } catch {
      // A pin that cannot be evaluated does not authorize action.
    }
    return decision(`pin_violation:${pin.id}`);
  }
  if (policy.requireComplete && completeness !== 'complete') return decision('incomplete');
  if (support < policy.minSupport) return decision('insufficient_support');
  if (loss !== undefined && loss >= policy.maxLoss) return decision('loss_threshold');
  if (mode === 'shadow') return decision('shadow_only');
  return decision('ok', true);
}

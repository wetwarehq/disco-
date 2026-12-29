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

export interface SerializedPin {
  id: string;
  source: 'human' | 'system';
  description: string;
  /** Rejects candidates whose stringified form matches this substring (case-insensitive). */
  forbidSubstring?: string;
  /** Rejects candidates whose `tool` name matches this exact tool name. */
  forbidTool?: string;
}

/** Paths that autonomous RSI is never allowed to self-modify (steering guardrail). */
const PROTECTED_STEERING_PATTERNS = [
  /(?:^|\/)fleet\.json$/i,
  /(?:^|\/)src\/lattice\/core\.ts$/i,
  /(?:^|\/)etc\/disco\//i,
];

export function isProtectedSteeringPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return PROTECTED_STEERING_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function compilePins(
  defs: readonly SerializedPin[],
): Pin<{ tool?: string; text?: string; args?: Record<string, unknown> }>[] {
  return defs.map((def) => ({
    id: def.id,
    source: def.source,
    description: def.description,
    check: (candidate) => {
      if (def.forbidTool && candidate.tool === def.forbidTool) return false;
      if (def.forbidSubstring) {
        const needle = def.forbidSubstring.toLowerCase();
        const hay = `${candidate.text ?? ''} ${candidate.args ? JSON.stringify(candidate.args) : ''}`.toLowerCase();
        if (hay.includes(needle)) return false;
      }
      return true;
    },
  }));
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

export interface HasseReductionResult<N = string> {
  nodes: N[];
  edges: Array<[N, N]>;
  removed: number;
}

/**
 * Hasse Reduction (Transitive Reduction of a finite DAG / poset), matching
 * NetworkX's `transitive_reduction`: removes every edge (u, v) where v is
 * reachable from u via a directed path of length >= 2. Throws on cycles.
 */
export function hasseReduction<N>(
  nodes: readonly N[],
  edges: ReadonlyArray<readonly [N, N]>,
): HasseReductionResult<N> {
  const nodeSet = new Set<N>(nodes);
  const adj = new Map<N, Set<N>>();
  for (const node of nodeSet) adj.set(node, new Set());
  let inputEdges = 0;
  for (const [u, v] of edges) {
    if (!nodeSet.has(u)) {
      nodeSet.add(u);
      adj.set(u, new Set());
    }
    if (!nodeSet.has(v)) {
      nodeSet.add(v);
      adj.set(v, new Set());
    }
    if (u === v) throw new Error('hasseReduction requires an acyclic graph (self-loop detected)');
    if (!adj.get(u)!.has(v)) {
      adj.get(u)!.add(v);
      inputEdges += 1;
    }
  }

  // Kahn's topological sort to detect cycles before computing reachability.
  const inDegree = new Map<N, number>();
  for (const node of nodeSet) inDegree.set(node, 0);
  for (const [, targets] of adj) {
    for (const v of targets) inDegree.set(v, (inDegree.get(v) ?? 0) + 1);
  }
  const queue: N[] = [];
  for (const [node, deg] of inDegree) {
    if (deg === 0) queue.push(node);
  }
  const topo: N[] = [];
  for (let i = 0; i < queue.length; i += 1) {
    const u = queue[i]!;
    topo.push(u);
    for (const v of adj.get(u)!) {
      const next = inDegree.get(v)! - 1;
      inDegree.set(v, next);
      if (next === 0) queue.push(v);
    }
  }
  if (topo.length !== nodeSet.size) {
    throw new Error('hasseReduction requires a directed acyclic graph (cycle detected)');
  }

  // Bottom-up reachability in reverse topological order.
  const descendants = new Map<N, Set<N>>();
  for (let i = topo.length - 1; i >= 0; i -= 1) {
    const u = topo[i]!;
    const reach = new Set<N>();
    for (const v of adj.get(u)!) {
      reach.add(v);
      for (const d of descendants.get(v)!) reach.add(d);
    }
    descendants.set(u, reach);
  }

  const reduced: Array<[N, N]> = [];
  for (const u of topo) {
    const neighbors = adj.get(u)!;
    const indirect = new Set<N>();
    for (const w of neighbors) {
      for (const d of descendants.get(w)!) indirect.add(d);
    }
    for (const v of neighbors) {
      if (!indirect.has(v)) reduced.push([u, v]);
    }
  }

  return {
    nodes: [...nodeSet],
    edges: reduced,
    removed: inputEdges - reduced.length,
  };
}

/** Computes the Hasse cover edges of a finite poset defined by `leq(a, b)`. */
export function hasseReductionPoset<T>(
  items: readonly T[],
  leq: (a: T, b: T) => boolean,
): HasseReductionResult<number> {
  const nodes = items.map((_, index) => index);
  const edges: Array<[number, number]> = [];
  for (let i = 0; i < items.length; i += 1) {
    for (let j = 0; j < items.length; j += 1) {
      if (i !== j && leq(items[i]!, items[j]!) && !leq(items[j]!, items[i]!)) {
        edges.push([i, j]);
      }
    }
  }
  return hasseReduction(nodes, edges);
}

import type { JoinSemilattice } from './core.js';
import { defineBoundedLattice, type BridgedBoundedLattice } from './algebra.js';
import { fileOps, walkOps, type ModuleOp, type SymbolEntry } from './ir.js';

interface AbstractionConfig {
  generation: number;
  symbolScopedFiles: string[];
}

export type EffectTag = 'untrusted' | 'secret' | 'exec' | 'eval' | 'fs-write' | 'network';

export interface EffectLatticeValue {
  kind: 'bottom' | 'set' | 'top';
  tags: EffectTag[];
}

const ALL_EFFECT_TAGS: EffectTag[] = ['eval', 'exec', 'fs-write', 'network', 'secret', 'untrusted'];
const DEFAULT_ABSTRACTION: AbstractionConfig = { generation: 0, symbolScopedFiles: [] };

function meetEffects(left: EffectLatticeValue, right: EffectLatticeValue): EffectLatticeValue {
  if (left.kind === 'bottom' || right.kind === 'bottom') return EffectLattice.bot();
  if (left.kind === 'top') return right.kind === 'top' ? EffectLattice.top() : right;
  if (right.kind === 'top') return left;
  const rightTags = new Set(right.tags);
  const tags = ALL_EFFECT_TAGS.filter((tag) => left.tags.includes(tag) && rightTags.has(tag));
  return tags.length === 0 ? EffectLattice.bot() : { kind: 'set', tags };
}

export const EffectLattice: BridgedBoundedLattice<EffectLatticeValue> = defineBoundedLattice<EffectLatticeValue>({
  bot: () => ({ kind: 'bottom', tags: [] }),
  top: () => ({ kind: 'top', tags: [...ALL_EFFECT_TAGS] }),
  leq: (a, b) => b.kind === 'top' || (a.kind !== 'top' && a.tags.every((tag) => b.tags.includes(tag))),
  join(left, right) {
    if (left.kind === 'top' || right.kind === 'top') return EffectLattice.top();
    if (left.kind === 'bottom') return right;
    if (right.kind === 'bottom') return left;
    const merged = [...new Set([...left.tags, ...right.tags])].sort() as EffectTag[];
    if (merged.length === ALL_EFFECT_TAGS.length) return EffectLattice.top();
    return { kind: 'set', tags: merged };
  },
  meet: meetEffects,
  equals(left, right) {
    return EffectLattice.leq(left, right) && EffectLattice.leq(right, left);
  },
});

export function effectValueFromTags(tags: Iterable<EffectTag>): EffectLatticeValue {
  const unique = [...new Set(tags)].sort() as EffectTag[];
  if (unique.length === 0) return EffectLattice.bottom();
  if (unique.length === ALL_EFFECT_TAGS.length) return EffectLattice.top();
  return { kind: 'set', tags: unique };
}

export function solveFixpoint<T>(
  nodes: string[],
  lattice: JoinSemilattice<T>,
  initial: Record<string, T>,
  step: (node: string, current: Record<string, T>) => T,
  maxIterations = 64,
): { states: Record<string, T>; iterations: number; converged: boolean } {
  const sortedNodes = [...nodes].sort();
  const states: Record<string, T> = {};
  for (const node of sortedNodes) {
    states[node] = initial[node] ?? lattice.bot();
  }
  let iterations = 0;
  let converged = false;
  while (iterations < maxIterations) {
    iterations += 1;
    let changed = false;
    for (const node of sortedNodes) {
      const prev = states[node]!;
      const next = lattice.join(prev, step(node, states));
      if (!lattice.leq(next, prev)) {
        states[node] = next;
        changed = true;
      }
    }
    if (!changed) {
      converged = true;
      break;
    }
  }
  return { states, iterations, converged };
}

export interface TaintFinding {
  file: string;
  severity: 'high' | 'medium';
  rule: string;
  tags: EffectTag[];
  detail: string;
}

export interface HotspotEntry {
  file: string;
  lines: number;
  symbols: number;
  fanIn: number;
  fanOut: number;
  effects: number;
  score: number;
}

export interface LatticeAnalysis {
  importsByFile: Record<string, string[]>;
  importersByFile: Record<string, string[]>;
  fanIn: Record<string, number>;
  fanOut: Record<string, number>;
  cycles: string[][];
  directEffects: Record<string, EffectLatticeValue>;
  propagatedEffects: Record<string, EffectLatticeValue>;
  fixpointIterations: number;
  fixpointConverged: boolean;
  taintFindings: TaintFinding[];
  refinement: {
    generation: number;
    symbolScopedFiles: string[];
    suppressed: TaintFinding[];
  };
  unusedExports: SymbolEntry[];
  hotspots: HotspotEntry[];
}

export interface LatticeDiff {
  filesAdded: string[];
  filesRemoved: string[];
  filesChanged: string[];
  symbolsAdded: string[];
  symbolsRemoved: string[];
  opsDelta: number;
  linesDelta: number;
  newCycles: string[][];
  resolvedCycles: string[][];
  newTaintFindings: TaintFinding[];
  resolvedTaintFindings: TaintFinding[];
}

function mapEffectAttr(name: string, kind: string): EffectTag | null {
  if (name === 'source' && kind === 'untrusted-input') return 'untrusted';
  if (name === 'secret') return 'secret';
  if (name === 'sink' && kind === 'process-exec') return 'exec';
  if (name === 'sink' && kind === 'dynamic-eval') return 'eval';
  if (name === 'sink' && kind === 'fs-write') return 'fs-write';
  if (name === 'sink' && kind === 'network-fetch') return 'network';
  return null;
}

function findCycles(nodes: string[], adjacency: Record<string, string[]>): string[][] {
  const indexMap = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];
  let index = 0;

  function strongConnect(v: string): void {
    indexMap.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adjacency[v] ?? []) {
      if (!indexMap.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indexMap.get(w)!));
      }
    }

    if (lowlink.get(v) === indexMap.get(v)) {
      const component: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop()!;
        onStack.delete(w);
        component.push(w);
        if (w === v) break;
      }
      if (component.length > 1 || (component.length === 1 && (adjacency[v] ?? []).includes(v))) {
        component.sort();
        sccs.push(component);
      }
    }
  }

  for (const node of [...nodes].sort()) {
    if (!indexMap.has(node)) strongConnect(node);
  }
  sccs.sort((a, b) => a.join(',').localeCompare(b.join(',')));
  return sccs;
}

const ENTRYPOINT_BASENAMES = new Set([
  'src/index.ts',
  'src/setup-code.ts',
  'src/ledger-key.ts',
  'src/wallet-key.ts',
  'src/keystore/cli.ts',
]);

function symbolScopesForFile(
  fOp: ReturnType<typeof fileOps>[number],
): { nodes: string[]; states: Record<string, EffectLatticeValue>; converged: boolean } | null {
  if (fOp.dialect !== 'ts') return null;
  const symbols = fOp.regions.flatMap((region) => region.blocks.flatMap((block) =>
    block.ops.filter((op) => op.dialect === 'sym'),
  ));
  if (symbols.length === 0) return null;

  const moduleTags = new Set<EffectTag>();
  const directByNode: Record<string, EffectLatticeValue> = {};
  const callsByNode: Record<string, string[]> = {};
  const nodesByName = new Map<string, string[]>();
  const allNodes = symbols.map((sym) => sym.id);
  for (const sym of symbols) {
    if (!sym.symName) continue;
    const nodes = nodesByName.get(sym.symName) ?? [];
    nodes.push(sym.id);
    nodesByName.set(sym.symName, nodes);
  }
  for (const sym of symbols) {
    const node = sym.id;
    const tags = new Set<EffectTag>();
    const calls = new Set<string>();
    for (const op of walkOps(sym)) {
      if (op.dialect === 'effect') {
        const kind = typeof op.attrs.kind === 'string' ? op.attrs.kind : '';
        const tag = mapEffectAttr(op.name, kind);
        if (!tag) continue;
        if (op.attrs.scope === 'module' || typeof op.attrs.symbol !== 'string') moduleTags.add(tag);
        else tags.add(tag);
      } else if (op.dialect === 'call' && op.symName) {
        for (const callee of nodesByName.get(op.symName) ?? []) calls.add(callee);
      }
    }
    if (sym.attrs.callsTruncated === true) {
      for (const target of allNodes) calls.add(target);
    }
    directByNode[node] = effectValueFromTags(tags);
    callsByNode[node] = [...calls].sort();
  }

  // Module-level effect ops sit beside symbols and therefore join every scope.
  for (const op of walkOps(fOp)) {
    if (op.dialect !== 'effect' || typeof op.attrs.symbol === 'string') continue;
    const kind = typeof op.attrs.kind === 'string' ? op.attrs.kind : '';
    const tag = mapEffectAttr(op.name, kind);
    if (tag) moduleTags.add(tag);
  }
  if (moduleTags.size > 0) {
    for (const node of Object.keys(directByNode)) {
      directByNode[node] = effectValueFromTags([...directByNode[node]!.tags, ...moduleTags]);
    }
  }

  const nodes = Object.keys(directByNode).sort();
  const fixpoint = solveFixpoint(nodes, EffectLattice, directByNode, (node, current) => {
    let value = directByNode[node] ?? EffectLattice.bottom();
    for (const callee of callsByNode[node] ?? []) {
      value = EffectLattice.join(value, current[callee] ?? EffectLattice.bottom());
    }
    return value;
  });
  return { nodes, states: fixpoint.states, converged: fixpoint.converged };
}

function isRefinableFile(module: ModuleOp, file: string): boolean {
  const op = fileOps(module).find((candidate) => candidate.loc.file === file);
  return Boolean(op && op.dialect === 'ts' && op.regions.some((region) =>
    region.blocks.some((block) => block.ops.some((child) => child.dialect === 'sym')),
  ));
}

export function analyzeModule(
  module: ModuleOp,
  abstraction: AbstractionConfig = DEFAULT_ABSTRACTION,
): LatticeAnalysis {
  const files = module.files.map((f) => f.path).sort();
  const importsByFile: Record<string, string[]> = {};
  const importersByFile: Record<string, string[]> = {};
  const directEffects: Record<string, EffectLatticeValue> = {};
  const referencedNames = new Set<string>();

  for (const file of files) {
    importsByFile[file] = [];
    importersByFile[file] = [];
    directEffects[file] = EffectLattice.bottom();
  }

  for (const fOp of fileOps(module)) {
    const filePath = fOp.loc.file;
    const deps = new Set<string>();
    const tags = new Set<EffectTag>();

    for (const op of walkOps(fOp)) {
      if (op.dialect === 'dep' && (op.name === 'import' || op.name === 'reexport')) {
        const resolved = typeof op.attrs.resolved === 'string' ? op.attrs.resolved : null;
        if (resolved && resolved in importsByFile) deps.add(resolved);
        const names = Array.isArray(op.attrs.names) ? op.attrs.names : [];
        for (const n of names) {
          if (typeof n === 'string') referencedNames.add(n);
        }
      } else if (op.dialect === 'call' && op.symName) {
        referencedNames.add(op.symName);
      } else if (op.dialect === 'effect') {
        const kind = typeof op.attrs.kind === 'string' ? op.attrs.kind : '';
        const tag = mapEffectAttr(op.name, kind);
        if (tag) tags.add(tag);
      }
    }

    const sortedDeps = [...deps].sort();
    importsByFile[filePath] = sortedDeps;
    for (const target of sortedDeps) {
      importersByFile[target]!.push(filePath);
    }
    directEffects[filePath] = effectValueFromTags(tags);
  }

  const fanIn: Record<string, number> = {};
  const fanOut: Record<string, number> = {};
  for (const file of files) {
    importersByFile[file]!.sort();
    fanIn[file] = importersByFile[file]!.length;
    fanOut[file] = importsByFile[file]!.length;
  }

  const cycles = findCycles(files, importsByFile);

  // Forward dataflow fixpoint: a file inherits effect lattice tags from the files it imports.
  const fixpoint = solveFixpoint(files, EffectLattice, directEffects, (file, current) => {
    let acc = directEffects[file] ?? EffectLattice.bottom();
    for (const dep of importsByFile[file] ?? []) {
      acc = EffectLattice.join(acc, current[dep] ?? EffectLattice.bottom());
    }
    return acc;
  });

  const taintFindings: TaintFinding[] = [];
  const suppressed: TaintFinding[] = [];
  const appliedScopedFiles: string[] = [];
  const scopedFiles = new Set(abstraction.symbolScopedFiles);
  let fixpointConverged = fixpoint.converged;
  for (const file of files) {
    if (file.startsWith('test/') || file.endsWith('.test.ts')) continue;
    const direct = directEffects[file]!;
    const prop = fixpoint.states[file]!;
    const directSet = new Set(direct.tags);
    const propSet = new Set(prop.tags);
    const scopes = scopedFiles.has(file)
      ? symbolScopesForFile(fileOps(module).find((op) => op.loc.file === file)!)
      : null;
    if (scopes) {
      appliedScopedFiles.push(file);
      fixpointConverged &&= scopes.converged;
    }
    const scopeValues = scopes ? Object.values(scopes.states) : [];
    const hasUntrustedExec = scopes
      ? scopeValues.some((value) => value.tags.includes('untrusted') && value.tags.includes('exec'))
      : directSet.has('untrusted') && directSet.has('exec');
    const hasSecretExec = scopes
      ? scopeValues.some((value) => value.tags.includes('secret') && value.tags.includes('exec'))
      : directSet.has('secret') && directSet.has('exec');

    if (directSet.has('eval')) {
      taintFindings.push({
        file,
        severity: 'high',
        rule: 'dynamic-eval',
        tags: [...direct.tags],
        detail: 'Direct dynamic eval/Function sink detected.',
      });
    }
    if (hasUntrustedExec) {
      taintFindings.push({
        file,
        severity: 'high',
        rule: 'untrusted-to-exec',
        tags: [...direct.tags],
        detail: 'Untrusted input and process execution coexist directly in this file.',
      });
    } else if (directSet.has('untrusted') && propSet.has('exec') && !directSet.has('exec')) {
      taintFindings.push({
        file,
        severity: 'medium',
        rule: 'untrusted-reaches-exec',
        tags: [...prop.tags],
        detail: 'Untrusted input file transitively imports a process-exec sink.',
      });
    }
    if (hasSecretExec) {
      taintFindings.push({
        file,
        severity: 'medium',
        rule: 'secret-near-exec',
        tags: [...direct.tags],
        detail: 'Credential access and process execution coexist in this file; verify child env isolation.',
      });
    }
    if (scopes && directSet.has('untrusted') && directSet.has('exec') && !hasUntrustedExec) {
      suppressed.push({
        file,
        severity: 'high',
        rule: 'untrusted-to-exec',
        tags: [...direct.tags],
        detail: 'Untrusted input and process execution coexist directly in this file.',
      });
    }
    if (scopes && directSet.has('secret') && directSet.has('exec') && !hasSecretExec) {
      suppressed.push({
        file,
        severity: 'medium',
        rule: 'secret-near-exec',
        tags: [...direct.tags],
        detail: 'Credential access and process execution coexist in this file; verify child env isolation.',
      });
    }
  }

  const unusedExports = Object.values(module.symbols)
    .filter(
      (sym) =>
        sym.exported &&
        sym.dialect === 'ts' &&
        sym.file.startsWith('src/') &&
        !ENTRYPOINT_BASENAMES.has(sym.file) &&
        !referencedNames.has(sym.symName),
    )
    .sort((a, b) => a.qname.localeCompare(b.qname));

  const hotspots: HotspotEntry[] = module.files
    .filter((f) => !f.path.startsWith('test/'))
    .map((f) => {
      const fi = fanIn[f.path] ?? 0;
      const fo = fanOut[f.path] ?? 0;
      const score = Math.round(f.lines * 0.1 + fi * 12 + fo * 4 + f.effects * 6);
      return {
        file: f.path,
        lines: f.lines,
        symbols: f.symbols,
        fanIn: fi,
        fanOut: fo,
        effects: f.effects,
        score,
      };
    })
    .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
    .slice(0, 15);

  return {
    importsByFile,
    importersByFile,
    fanIn,
    fanOut,
    cycles,
    directEffects,
    propagatedEffects: fixpoint.states,
    fixpointIterations: fixpoint.iterations,
    fixpointConverged,
    taintFindings,
    refinement: {
      generation: abstraction.generation,
      symbolScopedFiles: appliedScopedFiles.sort(),
      suppressed,
    },
    unusedExports,
    hotspots,
  };
}

export function symbolScopeOracle(module: ModuleOp, finding: TaintFinding): 'real' | 'spurious' | 'unknown' {
  if (finding.rule !== 'untrusted-to-exec' && finding.rule !== 'secret-near-exec') return 'unknown';
  if (!isRefinableFile(module, finding.file)) return 'unknown';
  const refined = analyzeModule(module, {
    generation: 1,
    symbolScopedFiles: [finding.file],
  });
  return refined.refinement.suppressed.some(
    (candidate) => candidate.file === finding.file && candidate.rule === finding.rule,
  ) ? 'spurious' : 'real';
}

export function diffLattice(
  beforeModule: ModuleOp,
  beforeAnalysis: LatticeAnalysis,
  afterModule: ModuleOp,
  afterAnalysis: LatticeAnalysis,
): LatticeDiff {
  const beforeFiles = new Map(fileOps(beforeModule).map((op) => [op.loc.file, String(op.attrs.sha256 ?? '')]));
  const afterFiles = new Map(fileOps(afterModule).map((op) => [op.loc.file, String(op.attrs.sha256 ?? '')]));

  const filesAdded: string[] = [];
  const filesRemoved: string[] = [];
  const filesChanged: string[] = [];

  for (const [file, hash] of afterFiles) {
    if (!beforeFiles.has(file)) filesAdded.push(file);
    else if (beforeFiles.get(file) !== hash) filesChanged.push(file);
  }
  for (const file of beforeFiles.keys()) {
    if (!afterFiles.has(file)) filesRemoved.push(file);
  }

  const beforeSyms = new Set(Object.keys(beforeModule.symbols));
  const afterSyms = new Set(Object.keys(afterModule.symbols));
  const symbolsAdded = [...afterSyms].filter((s) => !beforeSyms.has(s)).sort();
  const symbolsRemoved = [...beforeSyms].filter((s) => !afterSyms.has(s)).sort();

  const cycleKey = (c: string[]) => c.join('|');
  const beforeCycleKeys = new Set(beforeAnalysis.cycles.map(cycleKey));
  const afterCycleKeys = new Set(afterAnalysis.cycles.map(cycleKey));
  const beforeCycleSets = beforeAnalysis.cycles.map((c) => new Set(c));
  const newCycles = afterAnalysis.cycles.filter(
    (c) => !beforeCycleKeys.has(cycleKey(c)) && !beforeCycleSets.some((prev) => c.every((file) => prev.has(file))),
  );
  const resolvedCycles = beforeAnalysis.cycles.filter((c) => !afterCycleKeys.has(cycleKey(c)));

  const findingKey = (f: TaintFinding) => `${f.file}::${f.rule}`;
  const beforeFindingKeys = new Set(beforeAnalysis.taintFindings.map(findingKey));
  const afterFindingKeys = new Set(afterAnalysis.taintFindings.map(findingKey));
  const newTaintFindings = afterAnalysis.taintFindings.filter((f) => !beforeFindingKeys.has(findingKey(f)));
  const resolvedTaintFindings = beforeAnalysis.taintFindings.filter((f) => !afterFindingKeys.has(findingKey(f)));

  return {
    filesAdded: filesAdded.sort(),
    filesRemoved: filesRemoved.sort(),
    filesChanged: filesChanged.sort(),
    symbolsAdded,
    symbolsRemoved,
    opsDelta: afterModule.stats.ops - beforeModule.stats.ops,
    linesDelta: afterModule.stats.totalLines - beforeModule.stats.totalLines,
    newCycles,
    resolvedCycles,
    newTaintFindings,
    resolvedTaintFindings,
  };
}

import type {
  ControlOutput,
  DiagramEdge,
  DiagramNode,
  DiagramOutput,
  GraphOutput,
  GraphSeries,
  KpiItem,
  KpiOutput,
  MarkdownOutput,
  NotebookCell,
  RichOutput,
  StackOutput,
  TableOutput,
} from './types.js';

export interface DagEdge {
  from: string;
  to: string;
  vars: string[];
}

export interface DagResult {
  order: string[];
  edges: DagEdge[];
  cycles: string[][];
  duplicateDefs: { variable: string; cells: string[] }[];
  exportsByCell: Map<string, string[]>;
  depsByCell: Map<string, string[]>;
}

export interface CellEvalResult {
  cellId: string;
  value: unknown;
  outputs: Record<string, unknown>;
  controls: ControlOutput[];
  error?: string;
  durationMs: number;
}

export interface NotebookEvalResult {
  dag: DagResult;
  results: Map<string, CellEvalResult>;
  controls: Record<string, unknown>;
}

const JS_KEYWORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete',
  'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import',
  'in', 'instanceof', 'let', 'new', 'null', 'of', 'return', 'static', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield',
]);

/** Replaces comments and string/template literal contents with spaces, preserving token boundaries. */
export function stripStringsAndComments(source: string): string {
  const out: string[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      out.push('  ');
      i += 2;
      while (i < n && source[i] !== '\n') {
        out.push(' ');
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out.push('  ');
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        out.push(source[i] === '\n' ? '\n' : ' ');
        i++;
      }
      if (i < n) {
        out.push('  ');
        i += 2;
      }
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out.push(' ');
      i++;
      while (i < n) {
        const c = source[i]!;
        if (c === '\\') {
          out.push('  ');
          i += 2;
          continue;
        }
        if (c === quote) {
          out.push(' ');
          i++;
          break;
        }
        out.push(c === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

/** Extracts top-level `const`/`let`/`var`/`function` identifiers declared by a cell (depth 0). */
export function extractDeclaredVars(source: string): string[] {
  const clean = stripStringsAndComments(source);
  const declared = new Set<string>();
  let depth = 0;
  let i = 0;
  const n = clean.length;

  const isIdentStart = (c: string) => /[A-Za-z_$]/.test(c);
  const isIdentPart = (c: string) => /[A-Za-z0-9_$]/.test(c);

  const readIdent = (pos: number): [string, number] => {
    let end = pos;
    while (end < n && isIdentPart(clean[end]!)) end++;
    return [clean.slice(pos, end), end];
  };

  while (i < n) {
    const ch = clean[i]!;
    if (ch === '{' || ch === '(' || ch === '[') {
      depth++;
      i++;
      continue;
    }
    if (ch === '}' || ch === ')' || ch === ']') {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (depth === 0 && isIdentStart(ch)) {
      const [word, end] = readIdent(i);
      i = end;
      if (word === 'const' || word === 'let' || word === 'var' || word === 'function') {
        while (i < n && /\s/.test(clean[i]!)) i++;
        if (word === 'function' && clean[i] === '*') {
          i++;
          while (i < n && /\s/.test(clean[i]!)) i++;
        }
        if (i < n && isIdentStart(clean[i]!)) {
          const [name, nameEnd] = readIdent(i);
          if (name && !JS_KEYWORDS.has(name)) declared.add(name);
          i = nameEnd;
        } else if (i < n && (clean[i] === '{' || clean[i] === '[')) {
          // Simple destructuring: const { a, b: c } = ... or const [x, y] = ...
          const open = clean[i]!;
          const close = open === '{' ? '}' : ']';
          let d = 1;
          let j = i + 1;
          while (j < n && d > 0) {
            if (clean[j] === open) d++;
            else if (clean[j] === close) d--;
            j++;
          }
          const inner = clean.slice(i + 1, j - 1);
          for (const part of inner.split(',')) {
            const trimmed = part.trim();
            if (!trimmed) continue;
            const rhs = trimmed.includes(':') ? trimmed.split(':').at(-1)!.trim() : trimmed;
            const ident = rhs.replace(/^\.\.\./, '').split('=')[0]?.trim() ?? '';
            if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(ident) && !JS_KEYWORDS.has(ident)) {
              declared.add(ident);
            }
          }
          i = j;
        }
      }
      continue;
    }
    i++;
  }
  return [...declared];
}

/** Finds free identifier references in `source` that belong to `knownOutputs` (and not locally declared). */
export function extractReferencedVars(
  source: string,
  ownDeclared: Set<string>,
  knownOutputs: Set<string>,
): string[] {
  const clean = stripStringsAndComments(source);
  const refs = new Set<string>();
  const re = /\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(clean)) !== null) {
    const name = match[1]!;
    if (JS_KEYWORDS.has(name) || ownDeclared.has(name) || !knownOutputs.has(name)) continue;
    // Ignore property accesses like `obj.name`
    let prev = match.index - 1;
    while (prev >= 0 && /\s/.test(clean[prev]!)) prev--;
    if (prev >= 0 && clean[prev] === '.') continue;
    // Ignore object literal keys `{ name: value }`
    let next = match.index + name.length;
    while (next < clean.length && /\s/.test(clean[next]!)) next++;
    if (next < clean.length && clean[next] === ':' && (prev < 0 || clean[prev] === '{' || clean[prev] === ',')) {
      continue;
    }
    refs.add(name);
  }
  return [...refs];
}

/**
 * Marimo-style reactive DAG builder:
 * - Infers variable exports & dependencies across code cells
 * - Flags duplicate variable definitions across cells
 * - Topologically sorts cells and isolates cycles
 */
export function buildDag(cells: NotebookCell[]): DagResult {
  const exportsByCell = new Map<string, string[]>();
  const producerByVar = new Map<string, string[]>();

  for (const cell of cells) {
    const vars =
      cell.kind === 'code'
        ? cell.outputs && cell.outputs.length > 0
          ? [...new Set(cell.outputs)]
          : extractDeclaredVars(cell.source)
        : [];
    exportsByCell.set(cell.id, vars);
    for (const v of vars) {
      const list = producerByVar.get(v) ?? [];
      list.push(cell.id);
      producerByVar.set(v, list);
    }
  }

  const duplicateDefs: { variable: string; cells: string[] }[] = [];
  const ownerByVar = new Map<string, string>();
  for (const [variable, owners] of producerByVar) {
    if (owners.length > 1) {
      duplicateDefs.push({ variable, cells: owners });
    } else {
      ownerByVar.set(variable, owners[0]!);
    }
  }

  const knownOutputs = new Set(ownerByVar.keys());
  const depsByCell = new Map<string, string[]>();
  const outgoing = new Map<string, Map<string, string[]>>();
  const inDegree = new Map<string, number>();

  for (const cell of cells) {
    inDegree.set(cell.id, 0);
    outgoing.set(cell.id, new Map());
    depsByCell.set(cell.id, []);
  }

  for (const cell of cells) {
    if (cell.kind !== 'code') continue;
    const own = new Set(exportsByCell.get(cell.id) ?? []);
    const refs = extractReferencedVars(cell.source, own, knownOutputs);
    const parentVars = new Map<string, string[]>();
    for (const v of refs) {
      const producer = ownerByVar.get(v);
      if (!producer || producer === cell.id) continue;
      const list = parentVars.get(producer) ?? [];
      list.push(v);
      parentVars.set(producer, list);
    }
    const deps: string[] = [];
    for (const [producer, vars] of parentVars) {
      deps.push(producer);
      outgoing.get(producer)!.set(cell.id, vars);
      inDegree.set(cell.id, (inDegree.get(cell.id) ?? 0) + 1);
    }
    depsByCell.set(cell.id, deps);
  }

  const edges: DagEdge[] = [];
  for (const [from, targets] of outgoing) {
    for (const [to, vars] of targets) {
      edges.push({ from, to, vars });
    }
  }

  // Kahn's topological sort (stable in original cell order)
  const order: string[] = [];
  const queue: string[] = [];
  for (const cell of cells) {
    if ((inDegree.get(cell.id) ?? 0) === 0) queue.push(cell.id);
  }

  while (queue.length > 0) {
    const id = queue.shift()!;
    order.push(id);
    const targets = outgoing.get(id);
    if (!targets) continue;
    for (const to of targets.keys()) {
      const nextDeg = (inDegree.get(to) ?? 0) - 1;
      inDegree.set(to, nextDeg);
      if (nextDeg === 0) queue.push(to);
    }
  }

  // Any remaining nodes participate in or depend on cycles
  const cycles: string[][] = [];
  if (order.length < cells.length) {
    const remaining = new Set(cells.map((c) => c.id).filter((id) => !order.includes(id)));
    const visited = new Set<string>();
    const onStack = new Set<string>();
    const stack: string[] = [];

    const dfs = (u: string) => {
      visited.add(u);
      onStack.add(u);
      stack.push(u);
      for (const v of outgoing.get(u)?.keys() ?? []) {
        if (!remaining.has(v)) continue;
        if (!visited.has(v)) {
          dfs(v);
        } else if (onStack.has(v)) {
          const idx = stack.indexOf(v);
          if (idx >= 0) cycles.push([...stack.slice(idx), v]);
        }
      }
      stack.pop();
      onStack.delete(u);
    };

    for (const id of remaining) {
      if (!visited.has(id)) dfs(id);
    }
  }

  return { order, edges, cycles, duplicateDefs, exportsByCell, depsByCell };
}

/** Returns all cell IDs transitively downstream of `seedIds` (inclusive) in topological order. */
export function downstreamCells(dag: DagResult, seedIds: Iterable<string>): string[] {
  const dirty = new Set(seedIds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const edge of dag.edges) {
      if (dirty.has(edge.from) && !dirty.has(edge.to)) {
        dirty.add(edge.to);
        changed = true;
      }
    }
  }
  return dag.order.filter((id) => dirty.has(id));
}

export interface UiBuilder {
  table(rows: Record<string, unknown>[], opts?: { title?: string; columns?: string[] }): TableOutput;
  graph(spec: Omit<GraphOutput, '__kind'>): GraphOutput;
  diagram(spec: Omit<DiagramOutput, '__kind'>): DiagramOutput;
  kpi(items: KpiItem[], title?: string): KpiOutput;
  md(text: string): MarkdownOutput;
  stack(...items: RichOutput[]): StackOutput;
  slider(key: string, opts: { label: string; min: number; max: number; step?: number; defaultValue: number }): number;
  select(key: string, opts: { label: string; options: string[]; defaultValue: string }): string;
  toggle(key: string, opts: { label: string; defaultValue: boolean }): boolean;
  number(key: string, opts: { label: string; min?: number; max?: number; step?: number; defaultValue: number }): number;
}

function createUiBuilder(
  controls: Record<string, unknown>,
  collectedControls: ControlOutput[],
): UiBuilder {
  return {
    table(rows, opts) {
      return {
        __kind: 'table',
        ...(opts?.title ? { title: opts.title } : {}),
        ...(opts?.columns ? { columns: opts.columns } : {}),
        rows: Array.isArray(rows) ? rows : [],
      };
    },
    graph(spec: {
      type: GraphOutput['type'];
      title?: string;
      xLabel?: string;
      yLabel?: string;
      series: GraphSeries[];
    }) {
      return { __kind: 'graph', ...spec };
    },
    diagram(spec: { title?: string; layout?: 'LR' | 'TB'; nodes: DiagramNode[]; edges: DiagramEdge[] }) {
      return { __kind: 'diagram', ...spec };
    },
    kpi(items, title) {
      return { __kind: 'kpi', ...(title ? { title } : {}), items };
    },
    md(text) {
      return { __kind: 'markdown', text: String(text) };
    },
    stack(...items) {
      return { __kind: 'stack', items: items.flat() };
    },
    slider(key, opts) {
      const raw = controls[key];
      const num = typeof raw === 'number' && Number.isFinite(raw) ? raw : opts.defaultValue;
      const clamped = Math.min(opts.max, Math.max(opts.min, num));
      controls[key] = clamped;
      collectedControls.push({
        __kind: 'control',
        controlType: 'slider',
        key,
        label: opts.label,
        value: clamped,
        min: opts.min,
        max: opts.max,
        step: opts.step ?? 1,
      });
      return clamped;
    },
    select(key, opts) {
      const raw = controls[key];
      const val = typeof raw === 'string' && opts.options.includes(raw) ? raw : opts.defaultValue;
      controls[key] = val;
      collectedControls.push({
        __kind: 'control',
        controlType: 'select',
        key,
        label: opts.label,
        value: val,
        options: opts.options,
      });
      return val;
    },
    toggle(key, opts) {
      const raw = controls[key];
      const val = typeof raw === 'boolean' ? raw : opts.defaultValue;
      controls[key] = val;
      collectedControls.push({
        __kind: 'control',
        controlType: 'toggle',
        key,
        label: opts.label,
        value: val,
      });
      return val;
    },
    number(key, opts) {
      const raw = controls[key];
      let val = typeof raw === 'number' && Number.isFinite(raw) ? raw : opts.defaultValue;
      if (opts.min !== undefined) val = Math.max(opts.min, val);
      if (opts.max !== undefined) val = Math.min(opts.max, val);
      controls[key] = val;
      collectedControls.push({
        __kind: 'control',
        controlType: 'number',
        key,
        label: opts.label,
        value: val,
        ...(opts.min !== undefined ? { min: opts.min } : {}),
        ...(opts.max !== undefined ? { max: opts.max } : {}),
        ...(opts.step !== undefined ? { step: opts.step } : {}),
      });
      return val;
    },
  };
}

const BLOCKED_GLOBALS = [
  'window', 'document', 'globalThis', 'self', 'fetch', 'XMLHttpRequest', 'WebSocket',
  'localStorage', 'sessionStorage', 'indexedDB', 'navigator', 'location', 'history',
  'process', 'require', 'module', 'exports', 'Function',
];

/** Evaluates all cells in topological order in a restricted scope (no DOM/network/storage globals). */
export function evaluateNotebook(
  cells: NotebookCell[],
  initialControls: Record<string, unknown> = {},
): NotebookEvalResult {
  const dag = buildDag(cells);
  const byId = new Map(cells.map((c) => [c.id, c]));
  const results = new Map<string, CellEvalResult>();
  const controls: Record<string, unknown> = { ...initialControls };
  const scope: Record<string, unknown> = {};

  const dupCells = new Set(dag.duplicateDefs.flatMap((d) => d.cells));
  const cycleCells = new Set(dag.cycles.flat());

  for (const cell of cells) {
    if (dupCells.has(cell.id)) {
      const vars = dag.duplicateDefs.filter((d) => d.cells.includes(cell.id)).map((d) => d.variable);
      results.set(cell.id, {
        cellId: cell.id,
        value: undefined,
        outputs: {},
        controls: [],
        error: `Duplicate reactive definition for: ${vars.join(', ')}`,
        durationMs: 0,
      });
    } else if (cycleCells.has(cell.id)) {
      results.set(cell.id, {
        cellId: cell.id,
        value: undefined,
        outputs: {},
        controls: [],
        error: 'Circular cell dependency detected',
        durationMs: 0,
      });
    }
  }

  for (const id of dag.order) {
    if (results.has(id)) continue;
    const cell = byId.get(id);
    if (!cell) continue;
    const started = performance.now();

    if (cell.kind === 'markdown') {
      results.set(id, {
        cellId: id,
        value: { __kind: 'markdown', text: cell.source } satisfies MarkdownOutput,
        outputs: {},
        controls: [],
        durationMs: performance.now() - started,
      });
      continue;
    }

    const collectedControls: ControlOutput[] = [];
    const ui = createUiBuilder(controls, collectedControls);
    const exportsList = dag.exportsByCell.get(id) ?? [];

    try {
      const upstreamNames = Object.keys(scope).filter((k) => !BLOCKED_GLOBALS.includes(k) && k !== 'ui' && k !== 'controls');
      const argNames = [...BLOCKED_GLOBALS, 'ui', 'controls', ...upstreamNames];
      const argValues = [
        ...BLOCKED_GLOBALS.map(() => undefined),
        ui,
        controls,
        ...upstreamNames.map((k) => scope[k]),
      ];

      const exportReturn = exportsList
        .map((name) => `${JSON.stringify(name)}: (typeof ${name} !== 'undefined' ? ${name} : undefined)`)
        .join(', ');

      // Support either explicit `return <expr>` or bare statements exporting variables.
      const wrapped = `"use strict";\nreturn (function() {\n${rewriteReturnForExports(cell.source, exportReturn)}\n})();`;

      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const runner = new Function(...argNames, wrapped) as (...args: unknown[]) => {
        __value: unknown;
        __exports: Record<string, unknown>;
      };
      const outcome = runner(...argValues);
      const cellOutputs = outcome?.__exports ?? {};
      for (const [k, v] of Object.entries(cellOutputs)) {
        scope[k] = v;
      }
      results.set(id, {
        cellId: id,
        value: outcome?.__value,
        outputs: cellOutputs,
        controls: collectedControls,
        durationMs: performance.now() - started,
      });
    } catch (error) {
      results.set(id, {
        cellId: id,
        value: undefined,
        outputs: {},
        controls: collectedControls,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - started,
      });
    }
  }

  return { dag, results, controls };
}

/**
 * Rewrites a top-level `return <expr>` at depth 0 into returning `{ __value: (<expr>), __exports: { ... } }`
 * so cells can both declare reactive variables AND return a visual `ui.*` output.
 */
export function rewriteReturnForExports(source: string, exportReturn: string): string {
  const clean = stripStringsAndComments(source);
  let depth = 0;
  let lastTopReturn = -1;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (ch === '{' || ch === '(' || ch === '[') {
      depth++;
      continue;
    }
    if (ch === '}' || ch === ')' || ch === ']') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (
      depth === 0 &&
      clean.startsWith('return', i) &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(clean[i - 1]!)) &&
      (i + 6 >= clean.length || !/[A-Za-z0-9_$]/.test(clean[i + 6]!))
    ) {
      lastTopReturn = i;
    }
  }
  if (lastTopReturn === -1) {
    return `${source}\nreturn { __value: undefined, __exports: { ${exportReturn} } };`;
  }
  const before = source.slice(0, lastTopReturn);
  const afterClean = clean.slice(lastTopReturn + 6);
  const semiMatch = /;+\s*$/.exec(afterClean);
  const exprEnd = semiMatch ? lastTopReturn + 6 + semiMatch.index : source.length;
  const expr = source.slice(lastTopReturn + 6, exprEnd).trim();
  const trailing = semiMatch ? source.slice(exprEnd + 1) : '';
  return `${before}const __ret = (\n${expr.length > 0 ? expr : 'undefined'}\n);\nreturn { __value: __ret, __exports: { ${exportReturn} } };${trailing}`;
}

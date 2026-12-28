import { untrusted, type LoopTool } from '../agent/loop.js';
import { fileOps, fullOpName, walkOps, type ModuleOp } from './ir.js';
import type { LatticeAnalysis } from './analysis.js';
import type { CegarResult } from '../rsi/cegar.js';
import { printMlir, printModuleSummary } from './printer.js';

const MAX_TOOL_OUTPUT = 16_000;

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function intArg(args: Record<string, unknown>, key: string, fallback: number, max: number): number {
  const value = args[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(value)));
}

export function latticeTools(
  module: ModuleOp,
  analysis: LatticeAnalysis,
  dahRootHex: string,
  cegar?: CegarResult,
): LoopTool[] {
  const tools: LoopTool[] = [
    {
      name: 'lattice_summary',
      description:
        'Return the high-level MLIR source lattice summary, git/1 DAH root, dialect counts, dependency cycle count, taint finding count, and top complexity hotspots.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        const text = [
          printModuleSummary(module),
          '',
          '| Lattice Analysis | Value |',
          '| --- | --- |',
          `| \`git/1\` DAH root | \`${dahRootHex.slice(0, 16)}\` |`,
          `| Fixpoint iterations | ${analysis.fixpointIterations} (converged: ${analysis.fixpointConverged}) |`,
          `| Import cycles | ${analysis.cycles.length} |`,
          `| Taint / secret findings | ${analysis.taintFindings.length} |`,
          `| Potentially unused exports | ${analysis.unusedExports.length} |`,
        ].join('\n');
        return untrusted(text, MAX_TOOL_OUTPUT);
      },
    },
    {
      name: 'lattice_query',
      description:
        'Query MLIR operations in the lowered source lattice by dialect, op name, file prefix, symbol substring, or exported flag.',
      parameters: {
        type: 'object',
        properties: {
          dialect: { type: 'string', description: 'Dialect filter (ts, py, sh, doc, sym, dep, call, effect)' },
          op_name: { type: 'string', description: 'Operation name filter (e.g. func, import, invoke, sink, secret)' },
          file_prefix: { type: 'string', description: 'Relative path prefix (e.g. src/tools/)' },
          symbol: { type: 'string', description: 'Case-insensitive substring match on symName' },
          exported_only: { type: 'boolean', description: 'Only return ops with attrs.exported === true' },
          limit: { type: 'integer', description: 'Max ops to return (default 50, max 150)' },
        },
        additionalProperties: false,
      },
      async execute(args) {
        const dialect = stringArg(args, 'dialect');
        const opName = stringArg(args, 'op_name');
        const filePrefix = stringArg(args, 'file_prefix');
        const symQuery = stringArg(args, 'symbol')?.toLowerCase();
        const exportedOnly = args.exported_only === true;
        const limit = intArg(args, 'limit', 50, 150);

        const rows: string[] = [];
        let matched = 0;
        for (const fOp of fileOps(module)) {
          if (filePrefix && !fOp.loc.file.startsWith(filePrefix)) continue;
          for (const op of walkOps(fOp)) {
            if (dialect && op.dialect !== dialect) continue;
            if (opName && op.name !== opName) continue;
            if (symQuery && !(op.symName ?? '').toLowerCase().includes(symQuery)) continue;
            if (exportedOnly && op.attrs.exported !== true) continue;
            matched += 1;
            if (rows.length < limit) {
              const attrs = Object.entries(op.attrs)
                .slice(0, 4)
                .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
                .join(', ');
              rows.push(
                `| \`${fullOpName(op)}\` | \`${op.symName ?? '-'}\` | \`${op.loc.file}:${op.loc.line}\` | ${attrs || '-'} |`,
              );
            }
          }
        }
        if (rows.length === 0) return 'No matching MLIR operations.';
        const header = `Matched ${matched} ops (showing ${rows.length}):\n| Op | Symbol | Location | Attrs |\n| --- | --- | --- | --- |\n`;
        return untrusted(header + rows.join('\n'), MAX_TOOL_OUTPUT);
      },
    },
    {
      name: 'lattice_symbol',
      description:
        'Inspect a symbol in the MLIR symbol table: declaration location, exported status, line span, nested calls/effects, and cross-file references.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Symbol name or qualified name (file::symbol)' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      async execute(args) {
        const name = stringArg(args, 'name');
        if (!name) return 'name is required';
        const matches = Object.values(module.symbols).filter(
          (sym) => sym.symName === name || sym.qname === name,
        );
        if (matches.length === 0) return `Symbol "${name}" not found in lattice symbol table.`;

        const sections: string[] = [];
        for (const sym of matches.slice(0, 8)) {
          const callers: string[] = [];
          for (const fOp of fileOps(module)) {
            for (const op of walkOps(fOp)) {
              if (
                (op.dialect === 'call' && op.symName === sym.symName) ||
                (op.dialect === 'dep' &&
                  Array.isArray(op.attrs.names) &&
                  op.attrs.names.includes(sym.symName))
              ) {
                callers.push(`${op.loc.file}:${op.loc.line} (${fullOpName(op)})`);
              }
            }
          }
          sections.push(
            [
              `### \`${sym.qname}\``,
              `| Field | Value |`,
              `| --- | --- |`,
              `| Kind | \`${sym.kind}\` (${sym.dialect}) |`,
              `| Exported | ${sym.exported} |`,
              `| Location | \`${sym.file}:${sym.line}${sym.endLine ? `-${sym.endLine}` : ''}\` (${sym.lines} lines) |`,
              `| References (${callers.length}) | ${callers.slice(0, 15).join(', ') || '(none)'} |`,
            ].join('\n'),
          );
        }
        return untrusted(sections.join('\n\n'), MAX_TOOL_OUTPUT);
      },
    },
    {
      name: 'lattice_deps',
      description:
        'Inspect file-level dependency lattice: outgoing imports, incoming importers, fan-in/fan-out, and dependency cycles.',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'Optional relative file path; omit to list all cycles and top fan-in files' },
        },
        additionalProperties: false,
      },
      async execute(args) {
        const file = stringArg(args, 'file');
        if (file) {
          const outgoing = analysis.importsByFile[file];
          const incoming = analysis.importersByFile[file];
          if (!outgoing && !incoming) return `File "${file}" not found in lowered lattice.`;
          const relatedCycles = analysis.cycles.filter((cycle) => cycle.includes(file));
          const text = [
            `### Dependencies for \`${file}\``,
            `| Metric | Value |`,
            `| --- | --- |`,
            `| Fan-in | ${incoming?.length ?? 0} |`,
            `| Fan-out | ${outgoing?.length ?? 0} |`,
            `| Outgoing | ${(outgoing ?? []).map((p) => `\`${p}\``).join(', ') || '(none)'} |`,
            `| Incoming | ${(incoming ?? []).map((p) => `\`${p}\``).join(', ') || '(none)'} |`,
            `| Cycles | ${relatedCycles.map((c) => c.join(' -> ')).join('; ') || '(none)'} |`,
          ].join('\n');
          return untrusted(text, MAX_TOOL_OUTPUT);
        }

        const cycleRows =
          analysis.cycles.length > 0
            ? analysis.cycles.slice(0, 15).map((c, i) => `| ${i + 1} | ${c.map((p) => `\`${p}\``).join(' -> ')} |`).join('\n')
            : '| - | (no cycles) |';
        const topFanIn = Object.entries(analysis.fanIn)
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 12)
          .map(([p, count]) => `| \`${p}\` | ${count} | ${analysis.fanOut[p] ?? 0} |`)
          .join('\n');
        const text = [
          '### Dependency Cycles',
          '| # | Cycle |',
          '| --- | --- |',
          cycleRows,
          '',
          '### Top Fan-In Modules',
          '| File | Fan-In | Fan-Out |',
          '| --- | --- | --- |',
          topFanIn || '| (none) | 0 | 0 |',
        ].join('\n');
        return untrusted(text, MAX_TOOL_OUTPUT);
      },
    },
    {
      name: 'lattice_dataflow',
      description:
        'Inspect fixpoint join-semilattice dataflow results: taint/secret findings, complexity hotspots, and potentially unused exports.',
      parameters: {
        type: 'object',
        properties: {
          section: {
            type: 'string',
            enum: ['all', 'taint', 'hotspots', 'unused'],
            description: 'Which analysis section to return (default: all)',
          },
        },
        additionalProperties: false,
      },
      async execute(args) {
        const section = stringArg(args, 'section') ?? 'all';
        const parts: string[] = [];

        if (section === 'all' || section === 'taint') {
          const rows =
            analysis.taintFindings.length > 0
              ? analysis.taintFindings
                  .slice(0, 25)
                  .map((f) => `| ${f.severity} | \`${f.rule}\` | \`${f.file}\` | ${f.tags.join(', ')} | ${f.detail} |`)
                  .join('\n')
              : '| - | - | (none) | - | - |';
          parts.push(
            ['### Taint & Secret-Isolation Findings', '| Severity | Rule | File | Lattice Tags | Detail |', '| --- | --- | --- | --- | --- |', rows].join('\n'),
          );
        }

        if (section === 'all' || section === 'hotspots') {
          const rows =
            analysis.hotspots.length > 0
              ? analysis.hotspots
                  .map((h) => `| \`${h.file}\` | ${h.score} | ${h.lines} | ${h.fanIn} | ${h.fanOut} | ${h.effects} |`)
                  .join('\n')
              : '| (none) | 0 | 0 | 0 | 0 | 0 |';
          parts.push(
            ['### Complexity Hotspots', '| File | Score | Lines | Fan-In | Fan-Out | Effects |', '| --- | --- | --- | --- | --- | --- |', rows].join('\n'),
          );
        }

        if (section === 'all' || section === 'unused') {
          const rows =
            analysis.unusedExports.length > 0
              ? analysis.unusedExports
                  .slice(0, 30)
                  .map((s) => `| \`${s.symName}\` | \`${s.kind}\` | \`${s.file}:${s.line}\` |`)
                  .join('\n')
              : '| (none) | - | - |';
          parts.push(
            ['### Potentially Unused Exports', '| Symbol | Kind | Location |', '| --- | --- | --- |', rows].join('\n'),
          );
        }

        return untrusted(parts.join('\n\n'), MAX_TOOL_OUTPUT);
      },
    },
    {
      name: 'lattice_print_mlir',
      description:
        'Print canonical MLIR assembly for a specific file, dialect, or symbol (bounded to 12KB).',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'Exact relative file path or prefix' },
          dialect: { type: 'string', description: 'Optional dialect filter' },
          symbol: { type: 'string', description: 'Optional symbol name filter' },
        },
        additionalProperties: false,
      },
      async execute(args) {
        const file = stringArg(args, 'file');
        const dialect = stringArg(args, 'dialect');
        const symbol = stringArg(args, 'symbol');
        const mlir = printMlir(module, {
          ...(file ? { file } : {}),
          ...(dialect ? { dialect } : {}),
          ...(symbol ? { symbol } : {}),
          maxBytes: 12 * 1024,
        });
        return untrusted(mlir, MAX_TOOL_OUTPUT);
      },
    },
  ];
  if (cegar) {
    tools.push(
      {
        name: 'lattice_abstraction_loss',
        description: 'Return bounded abstraction-loss metrics and the real and spurious coexistence findings.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        async execute() {
          return untrusted(JSON.stringify({
            loss: cegar.loss,
            real: cegar.real,
            spurious: cegar.spurious,
          }, null, 2), MAX_TOOL_OUTPUT);
        },
      },
      {
        name: 'lattice_refinements',
        description: 'Return symbol-scoped abstraction refinements, suppressed findings, FCA implications, and trace root.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        async execute() {
          return untrusted(JSON.stringify({
            generation: cegar.abstraction.generation,
            symbolScopedFiles: cegar.abstraction.symbolScopedFiles,
            suppressed: analysis.refinement.suppressed,
            implications: cegar.implications,
            fcaComplete: cegar.fcaComplete,
            traceRoot: cegar.traceRoot,
          }, null, 2), MAX_TOOL_OUTPUT);
        },
      },
    );
  }
  return tools;
}

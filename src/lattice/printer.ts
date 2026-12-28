import {
  formatMlirType,
  fullOpName,
  type AttributeValue,
  type Location,
  type ModuleOp,
  type Operation,
} from './ir.js';

export interface PrintMlirOptions {
  file?: string;
  dialect?: string;
  symbol?: string;
  maxBytes?: number;
}

const DEFAULT_MAX_BYTES = 32 * 1024;

function escapeMlirString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
}

export function formatAttribute(value: AttributeValue): string {
  if (value === null) return 'unit';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '0';
  if (typeof value === 'string') return `"${escapeMlirString(value)}"`;
  if (Array.isArray(value)) return `[${value.map(formatAttribute).join(', ')}]`;
  const entries = Object.keys(value)
    .sort()
    .map((key) => `${key} = ${formatAttribute(value[key]!)}`);
  return `{${entries.join(', ')}}`;
}

function formatAttrs(attrs: Record<string, AttributeValue>): string {
  const keys = Object.keys(attrs).sort();
  if (keys.length === 0) return '';
  return `{${keys.map((key) => `${key} = ${formatAttribute(attrs[key]!)}`).join(', ')}}`;
}

function formatLocation(loc: Location): string {
  const col = loc.col ?? 1;
  return `loc("${escapeMlirString(loc.file)}":${loc.line}:${col})`;
}

function formatSymbol(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_$.]*$/.test(name) ? `@${name}` : `@"${escapeMlirString(name)}"`;
}

function opMatchesFilter(
  op: Operation,
  filter?: { dialect?: string; symbol?: string },
): boolean {
  if (!filter?.dialect && !filter?.symbol) return true;
  const selfMatches =
    (!filter.dialect || op.dialect === filter.dialect) &&
    (!filter.symbol || op.symName === filter.symbol);
  if (selfMatches) return true;
  for (const region of op.regions) {
    for (const block of region.blocks) {
      for (const child of block.ops) {
        if (opMatchesFilter(child, filter)) return true;
      }
    }
  }
  return false;
}

function printOp(op: Operation, indent: number, lines: string[], filter?: { dialect?: string; symbol?: string }): void {
  const pad = '  '.repeat(indent);
  const resultsPrefix =
    op.results.length > 0 ? `${op.results.map((result) => result.id).join(', ')} = ` : '';
  const symPart = op.symName !== undefined ? ` ${formatSymbol(op.symName)}` : '';
  const operandsPart = op.operands.length > 0 ? `(${op.operands.join(', ')})` : '';
  const attrsText = formatAttrs(op.attrs);
  const attrsPart = attrsText ? ` attributes ${attrsText}` : '';
  const typePart =
    op.results.length > 0
      ? ` : ${op.results.length === 1 ? formatMlirType(op.results[0]!.type) : `(${op.results.map((r) => formatMlirType(r.type)).join(', ')})`}`
      : '';
  const locPart = ` ${formatLocation(op.loc)}`;

  if (op.regions.length === 0) {
    lines.push(`${pad}${resultsPrefix}${fullOpName(op)}${symPart}${operandsPart}${attrsPart}${typePart}${locPart}`);
    return;
  }

  lines.push(`${pad}${resultsPrefix}${fullOpName(op)}${symPart}${operandsPart}${attrsPart}${typePart} {`);
  for (const region of op.regions) {
    for (const block of region.blocks) {
      const showLabel = region.blocks.length > 1 || block.args.length > 0;
      if (showLabel) {
        const blockArgs =
          block.args.length > 0
            ? `(${block.args.map((arg) => `${arg.id}: ${formatMlirType(arg.type)}`).join(', ')})`
            : '';
        lines.push(`${pad}  ^${block.label}${blockArgs}:`);
      }
      const childIndent = showLabel ? indent + 2 : indent + 1;
      for (const child of block.ops) {
        if (!opMatchesFilter(child, filter)) continue;
        printOp(child, childIndent, lines, filter);
      }
    }
  }
  lines.push(`${pad}}${locPart}`);
}

export function printMlir(module: ModuleOp, options: PrintMlirOptions = {}): string {
  const maxBytes = Math.max(256, options.maxBytes ?? DEFAULT_MAX_BYTES);
  const filter = {
    ...(options.dialect ? { dialect: options.dialect } : {}),
    ...(options.symbol ? { symbol: options.symbol } : {}),
  };
  const topBlock = module.root.regions[0]?.blocks[0];
  const children = (topBlock?.ops ?? []).filter((fileOp) => {
    if (options.file && fileOp.loc.file !== options.file && !fileOp.loc.file.startsWith(options.file)) {
      return false;
    }
    return opMatchesFilter(fileOp, filter);
  });

  const emptyRoot: Operation = {
    ...module.root,
    regions: [{ blocks: [{ label: 'bb0', args: [], ops: [] }] }],
  };
  const shellLines: string[] = [];
  printOp(emptyRoot, 0, shellLines);
  const openLine = shellLines[0] ?? 'builtin.module {';
  const closeLine = shellLines[shellLines.length - 1] ?? '}';
  const truncLine = `  // [mlir truncated at ${maxBytes} bytes]`;
  const reserveBytes = Buffer.byteLength(`\n${truncLine}\n${closeLine}`, 'utf8');

  let body = openLine;
  let truncated = false;
  for (const child of children) {
    const childLines: string[] = [];
    printOp(child, 1, childLines, filter);
    const blockText = `\n${childLines.join('\n')}`;
    if (Buffer.byteLength(body, 'utf8') + Buffer.byteLength(blockText, 'utf8') + reserveBytes > maxBytes) {
      truncated = true;
      break;
    }
    body += blockText;
  }

  return truncated ? `${body}\n${truncLine}\n${closeLine}` : `${body}\n${closeLine}`;
}

export function printModuleSummary(module: ModuleOp): string {
  const { stats } = module;
  const dialectRows = Object.entries(stats.dialects)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([dialect, count]) => `| \`${dialect}\` | ${count} |`)
    .join('\n');
  const largestFiles = [...module.files]
    .sort((left, right) => right.lines - left.lines || left.path.localeCompare(right.path))
    .slice(0, 10)
    .map(
      (file) =>
        `| \`${file.path}\` | \`${file.dialect}\` | ${file.lines} | ${file.symbols} | ${file.imports} | ${file.effects} |`,
    )
    .join('\n');

  return [
    `### Source Lattice Summary (\`${module.name}\`)`,
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Files lowered | ${stats.files}${stats.skippedFiles ? ` (${stats.skippedFiles} skipped)` : ''} |`,
    `| Total lines | ${stats.totalLines} |`,
    `| MLIR ops | ${stats.ops} |`,
    `| Symbols | ${stats.symbols} |`,
    `| Imports / deps | ${stats.imports} |`,
    `| Call sites | ${stats.calls} |`,
    `| Effects / taint / secrets | ${stats.effects} |`,
    '',
    '#### Dialects',
    '| Dialect | Files |',
    '| --- | --- |',
    dialectRows || '| (none) | 0 |',
    '',
    '#### Largest Files',
    '| File | Dialect | Lines | Symbols | Imports | Effects |',
    '| --- | --- | --- | --- | --- | --- |',
    largestFiles || '| (none) | - | 0 | 0 | 0 | 0 |',
  ].join('\n');
}

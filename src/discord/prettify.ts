import type { REST } from 'discord.js';

const MESSAGE_LIMIT = 2000;
const EMBED_DESCRIPTION_LIMIT = 4096;
const EMBED_FIELD_LIMIT = 1024;

const FENCED = /```[\s\S]*?(?:```|$)/.source;
const INLINE_CODE = /(?<!`)(?<tick>`{1,2})(?!`)[^\n]*?[^`\n]\k<tick>(?!`)/.source;
const URL = /https?:\/\/[^\s<>]+/.source;

const MATH = new RegExp(
  [
    `(?<code>${FENCED}|${INLINE_CODE}|${URL})`,
    /(?<env>\\begin\{(?<name>[A-Za-z]+\*?)\}[\s\S]*?\\end\{\k<name>\})/.source,
    /(?<!\\)\$\$(?<dollars>[^$]+?)\$\$/.source,
    /(?<!\\)\\\[(?<brackets>(?:(?!\\\[)[\s\S])+?)\\\]/.source,
    /(?<!\\)\\\((?<parens>[^\n]+?)\\\)/.source,
    /(?<![\\\w$])\$(?<dollar>[^\s$`](?:[^$\n`]*[^\s$`\\])?)\$(?![\w$])/.source,
  ].join('|'),
  'g',
);

/** Separates math from prices (`$5`), shell variables and escaped Markdown such as `\[cmd\]`. */
function looksLikeMath(tex: string): boolean {
  const body = tex.trim();
  const prose = body.replace(/\\(?:text|textbf|textit|mathrm|operatorname)\{[^}]*\}/g, '').replace(/\\[A-Za-z]+/g, '');
  if (/[A-Za-z]{3,}\s+[A-Za-z]{2,}/.test(prose)) return false;
  return (
    /\\[A-Za-z]|[\^=<>+≤≥≠∈∑∫]|(?<![A-Za-z])[A-Za-z]_[\w{]/.test(body) ||
    /^[A-Za-z]'?$/.test(body) ||
    /^[A-Za-z]\([A-Za-z0-9, ]+\)$/.test(body)
  );
}

/** Inline math that reads poorly on one line gets its own block. */
function isHeavyMath(tex: string): boolean {
  return tex.trim().length > 40 || /\\(?:[dt]?frac|sum|prod|int|oint|lim|begin|[pbvB]?matrix|cases|binom)(?![A-Za-z])|\\\\/.test(tex);
}

function fence(lang: string, body: string): string {
  return `\`\`\`${lang}\n${body}\n\`\`\``;
}

function displayMath(source: string, start: number, end: number, tex: string): string {
  const before = source.slice(source.lastIndexOf('\n', start - 1) + 1, start);
  const quote = /^\s*(?:> ?)+/.exec(before)?.[0] ?? '';
  const lines = tex.split('\n').map((line, i) => (quote && i > 0 ? line.replace(/^\s*(?:> ?)+/, '') : line));
  const block = fence('latex', lines.join('\n').trim()).split('\n').join(`\n${quote}`);
  const lead = before.slice(quote.length).trim() ? `\n${quote}` : '';
  const trail = /^[^\S\n]*(?:\n|$)/.test(source.slice(end)) ? '' : `\n${quote}`;
  return `${lead}${block}${trail}`;
}

function fenceMath(text: string): string {
  return text.replace(MATH, (match: string, ...args: unknown[]) => {
    const groups = args.at(-1) as Record<string, string | undefined>;
    const source = args.at(-2) as string;
    const offset = args.at(-3) as number;
    if (groups.code !== undefined) return match;
    const inline = groups.parens ?? groups.dollar;
    if (inline !== undefined) {
      if (!looksLikeMath(inline) || inline.includes('`')) return match;
      return isHeavyMath(inline)
        ? displayMath(source, offset, offset + match.length, inline)
        : `\`${inline.trim()}\``;
    }
    const display = groups.env ?? groups.dollars ?? groups.brackets ?? '';
    const standalone = groups.dollars !== undefined && /^\s*\n[\s\S]*\S[\s\S]*\n\s*$/.test(display);
    if (display.includes('```') || !(groups.env || standalone || looksLikeMath(display))) return match;
    return displayMath(source, offset, offset + match.length, display);
  });
}

function isJsonDocument(block: string): boolean {
  if (!/^[[{]/.test(block)) return false;
  try {
    const value: unknown = JSON.parse(block);
    return Array.isArray(value) ? value.some((item) => typeof item === 'object' && item !== null) : true;
  } catch {
    return false;
  }
}

const matches = (pattern: RegExp) => (block: string) => pattern.test(block);

/** Each test sees whole paragraphs, so prose that merely mentions a DSL is left alone. */
const BLOCK_DSLS: { lang: string; test: (block: string) => boolean }[] = [
  {
    lang: 'mermaid',
    test: matches(
      /^(?:(?:graph|flowchart)[ \t]+(?:TB|TD|BT|RL|LR)\b[^\n]*|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|gitGraph|mindmap|timeline|pie(?:[ \t]+(?:title|showData)\b[^\n]*)?)[ \t]*\n+[ \t]*\S/,
    ),
  },
  { lang: 'dot', test: matches(/^(?:strict\s+)?(?:di)?graph\b[^\n{]*\{[\s\S]*\}$/) },
  { lang: 'json', test: isJsonDocument },
  {
    lang: 'sql',
    test: matches(/^(?:SELECT\s[\s\S]+\sFROM\s|INSERT INTO\s|UPDATE\s[\s\S]+\sSET\s|DELETE FROM\s|CREATE (?:TABLE|VIEW|INDEX)\s|WITH\s+\w+\s+AS\s*\()[\s\S]*;$/),
  },
  { lang: 'xml', test: matches(/^<(?:\?xml|svg|math|!DOCTYPE|html)\b[\s\S]*>$/i) },
  { lang: 'prolog', test: matches(/^(?:[a-z]\w*\([^\n]*\)\s*(?::-[^\n]*)?\.(?:\n|$))+$/) },
  { lang: 'mlir', test: matches(/^builtin\.module\b[^\n]*\{[\s\S]*\}\s*$/) },
  { lang: '', test: matches(/^(?:\[[\w-]+\]\s*)?[A-Z]{2,}\b[^\n{}]*\)\s*\{[\s\S]*\}\s*;?$/) },
];

/** Follows hunk line counts, because blank context lines make a patch span paragraphs. */
function fenceDiffs(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    const indent = /^([ \t]*)diff --git /.exec(lines[i]!)?.[1];
    if (indent === undefined) {
      out.push(lines[i++]!);
      continue;
    }
    const dedent = (line: string) => (line.startsWith(indent) ? line.slice(indent.length) : line.trim() ? line : '');
    const start = i++;
    let before = 0;
    let after = 0;
    let hunks = 0;
    for (; i < lines.length; i++) {
      const line = dedent(lines[i]!);
      const inHunk = before > 0 || after > 0;
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        before = Number(hunk[1] ?? 1);
        after = Number(hunk[2] ?? 1);
        hunks++;
      } else if (inHunk && /^(?:[ +\-\\]|$)/.test(line)) {
        if (!/^[+\\]/.test(line)) before--;
        if (!/^[-\\]/.test(line)) after--;
      } else if (!line.trim() || inHunk || (hunks > 0 && !/^(?:diff --git |\\ |index |--- |\+\+\+ |(?:new|deleted|old) (?:file )?mode |(?:dis)?similarity index |rename |copy |Binary files )/.test(line))) {
        break;
      }
    }
    let end = i;
    // A truncated hunk may have consumed the blank lines before the following prose.
    if (before > 0 || after > 0) while (!lines[end - 1]!.trim()) end--;
    out.push(fence('diff', lines.slice(start, end).map(dedent).join('\n')), ...lines.slice(end, i));
  }
  return out.join('\n');
}

const MAX_BLOCK_PARAGRAPHS = 12;

function fenceBlocks(text: string): string {
  const parts = text.split(/(\n[ \t]*\n+)/);
  let out = '';
  for (let i = 0; i < parts.length; i += 2) {
    let matched = false;
    if (/^\s*[a-z<[{A-Z]/.test(parts[i]!)) {
      const last = Math.min(parts.length - 1, i + 2 * (MAX_BLOCK_PARAGRAPHS - 1));
      // A DSL document may contain blank lines: continue only into indented or closing paragraphs.
      let end = i;
      while (end + 2 <= last && /^(?:[ \t]+\S|[}\])])/.test(parts[end + 2]!)) end += 2;
      for (; end >= i && !matched; end -= 2) {
        const raw = parts.slice(i, end + 1).join('');
        const body = raw.trim();
        const dsl = BLOCK_DSLS.find((candidate) => candidate.test(body));
        if (!dsl) continue;
        const at = raw.indexOf(body);
        out += raw.slice(0, at) + fence(dsl.lang, body) + raw.slice(at + body.length) + (parts[end + 1] ?? '');
        i = end;
        matched = true;
      }
    }
    if (!matched) out += parts[i]! + (parts[i + 1] ?? '');
  }
  return out;
}

type TableAlign = 'left' | 'center' | 'right';

function splitTableRow(line: string): string[] | null {
  if (!line.includes('|')) return null;
  let inner = line.trim();
  const hasOuterPipe = inner.startsWith('|') || /(?:^|[^\\])\|$/.test(inner);
  if (inner.startsWith('|')) inner = inner.slice(1);
  if (/(?:^|[^\\])\|$/.test(inner)) inner = inner.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && inner[i + 1] === '|') {
      current += '|';
      i++;
    } else if (inner[i] === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += inner[i]!;
    }
  }
  cells.push(current.trim());
  if (!hasOuterPipe && cells.length < 2) return null;
  return cells;
}

function parseTableSeparator(line: string, expectedCols: number): TableAlign[] | null {
  const cells = splitTableRow(line);
  if (!cells || cells.length !== expectedCols) return null;
  const aligns: TableAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return null;
    if (cell.startsWith(':') && cell.endsWith(':')) aligns.push('center');
    else if (cell.endsWith(':')) aligns.push('right');
    else aligns.push('left');
  }
  return aligns;
}

function joinNaturalList(values: string[]): string {
  if (values.length < 2) return values[0] ?? '';
  if (values.length === 2) return `${values[0]} and ${values[1]}`;
  return `${values.slice(0, -1).join(', ')}, and ${values.at(-1)}`;
}

function escapeMathText(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\$/g, '\\$');
}

function renderListTable(header: string[], rows: string[][]): string {
  const renderHeader = (escapeMath = false): string => {
    const cells = header.filter(Boolean).map((cell) => (escapeMath ? escapeMathText(cell) : cell));
    if (cells.length === 0) return '';
    const line = `- Columns: ${joinNaturalList(cells)}`;
    return !escapeMath && fenceMath(line) !== line ? renderHeader(true) : line;
  };
  const renderedRows = rows.flatMap((row) => {
    const label = row[0] ?? '';
    const clauses = row.slice(1).flatMap((cell, index) => {
      if (!cell) return [];
      const heading = header[index + 1] ?? '';
      return [heading ? `${heading} is ${cell}` : cell];
    });
    if (!label && clauses.length === 0) return [];
    const render = (escapeMath = false): string => {
      const renderedLabel = label
        ? `**${(escapeMath ? escapeMathText(label) : label).replace(/\*/g, '\\*')}**${clauses.length ? ': ' : ''}`
        : '';
      const renderedClauses = clauses.map((clause) => (escapeMath ? escapeMathText(clause) : clause));
      return `- ${renderedLabel}${joinNaturalList(renderedClauses)}`;
    };
    const line = render();
    return [fenceMath(line) !== line ? render(true) : line];
  });
  return renderedRows.length ? renderedRows.join('\n') : renderHeader();
}

function isTableInterrupt(line: string): boolean {
  const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
  return (
    /^[ \t]{0,3}#{1,6}(?:[ \t]|$)/.test(clean) ||
    /^[ \t]{0,3}(?:`{3,}|~{3,})/.test(clean) ||
    /^[ \t]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(clean) ||
    /^[ \t]{0,3}(?:[-*+]|\d{1,9}[.)])[ \t]/.test(clean) ||
    /^[ \t]{0,3}>/.test(clean)
  );
}

/** Renders Markdown tables as natural-language bullet lists. */
function listTables(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    if (i + 1 >= lines.length) {
      out.push(lines[i++]!);
      continue;
    }
    const quote = /^([ \t]*(?:> ?)*)/.exec(lines[i]!)?.[1] ?? '';
    const stripQuote = (line: string): string | null => {
      if (!quote) return line;
      return line.startsWith(quote) ? line.slice(quote.length) : null;
    };
    const headerLine = stripQuote(lines[i]!);
    const sepLine = stripQuote(lines[i + 1]!);
    if (headerLine === null || sepLine === null) {
      out.push(lines[i++]!);
      continue;
    }
    const header = splitTableRow(headerLine);
    const separator = header ? parseTableSeparator(sepLine, header.length) : null;
    if (!header || !separator) {
      out.push(lines[i++]!);
      continue;
    }
    const start = i;
    const rows: string[][] = [];
    let j = i + 2;
    while (j < lines.length) {
      const stripped = stripQuote(lines[j]!);
      if (stripped === null || !stripped.trim()) break;
      if (isTableInterrupt(stripped)) break;
      const cells = splitTableRow(stripped) ?? [stripped.trim()];
      rows.push(cells);
      j++;
    }
    const rawSlice = lines.slice(start, j);
    if (rawSlice.some((line) => line.includes('```'))) {
      out.push(...rawSlice);
    } else {
      const rendered = renderListTable(header, rows);
      if (rendered) {
        const renderedLines = rendered.split('\n');
        out.push(...(quote ? renderedLines.map((line) => `${quote}${line}`) : renderedLines));
      }
    }
    i = j;
  }
  return out.join('\n');
}

function outsideFences(text: string, format: (part: string) => string): string {
  return text
    .split(new RegExp(`(${FENCED})`))
    .map((part, i) => (i % 2 ? part : format(part)))
    .join('');
}

function format(text: string): string {
  return fenceMath(outsideFences(outsideFences(outsideFences(text, fenceDiffs), listTables), fenceBlocks));
}

/** Puts unfenced DSL source (math, diagrams, data, queries) in code blocks; sends text unchanged if a second pass would change it. */
export function prettify(text: string): string {
  const once = format(text);
  return format(once) === once ? once : text;
}

function prettifyWithin(value: unknown, limit: number): unknown {
  if (typeof value !== 'string') return value;
  const pretty = prettify(value);
  return pretty.length <= limit ? pretty : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function prettifyMessage(message: Record<string, unknown>): Record<string, unknown> {
  const out = { ...message };
  if ('content' in out) out.content = prettifyWithin(out.content, MESSAGE_LIMIT);
  if (Array.isArray(out.embeds)) {
    out.embeds = out.embeds.map((embed: unknown) => {
      if (!isRecord(embed)) return embed;
      return {
        ...embed,
        ...('description' in embed ? { description: prettifyWithin(embed.description, EMBED_DESCRIPTION_LIMIT) } : {}),
        ...(Array.isArray(embed.fields)
          ? {
              fields: embed.fields.map((field: unknown) =>
                isRecord(field) ? { ...field, value: prettifyWithin(field.value, EMBED_FIELD_LIMIT) } : field,
              ),
            }
          : {}),
      };
    });
  }
  return out;
}

const MESSAGE_ROUTE = /^\/(?:channels\/\d+\/messages|webhooks\/\d+\/|interactions\/\d+\/[^/]+\/callback)/;

/** Every send, edit, reply and webhook post goes through REST, so no call site can skip the formatter. */
export function prettifyOutgoing(rest: Pick<REST, 'request'>): void {
  const request = rest.request.bind(rest);
  rest.request = (options) => {
    const { body } = options;
    if (!MESSAGE_ROUTE.test(options.fullRoute) || !isRecord(body)) return request(options);
    const next = prettifyMessage(body);
    if (isRecord(next.data)) next.data = prettifyMessage(next.data);
    return request({ ...options, body: next });
  };
}

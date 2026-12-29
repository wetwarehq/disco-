import { createHash } from 'node:crypto';
import { lstat, open, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, extname, join, posix, relative, resolve, sep } from 'node:path';
import {
  createOp,
  createRegion,
  mlirType,
  type DialectName,
  type FileSummary,
  type ModuleOp,
  type Operation,
  type SymbolEntry,
} from './ir.js';

export interface LowerOptions {
  name?: string;
  pathPrefix?: string;
  maxFiles?: number;
  maxFileBytes?: number;
}

const DEFAULT_MAX_FILES = 600;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const FILE_PROBE_BYTES = 8192;
const SKIPPED_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'coverage', 'vendor']);
const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const PY_EXTENSIONS = new Set(['.py', '.pyi']);
const SH_EXTENSIONS = new Set(['.sh', '.bash', '.zsh']);
const GENERIC_CODE_EXTENSIONS = new Set([
  '.go',
  '.rs',
  '.lean',
  '.c',
  '.h',
  '.cc',
  '.cpp',
  '.hpp',
  '.java',
  '.kt',
  '.swift',
  '.rb',
  '.zig',
  '.sol',
  '.sql',
]);

const JS_CALL_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'throw',
  'new',
  'typeof',
  'delete',
  'await',
  'yield',
  'function',
  'class',
  'super',
  'import',
  'export',
  'from',
  'as',
  'case',
  'else',
]);

const PY_CALL_KEYWORDS = new Set([
  'if',
  'elif',
  'for',
  'while',
  'with',
  'return',
  'yield',
  'raise',
  'assert',
  'def',
  'class',
  'lambda',
  'not',
  'and',
  'or',
  'in',
]);

interface EffectRule {
  name: 'source' | 'sink' | 'secret' | 'io';
  kind: string;
  pattern: RegExp;
}

const TS_EFFECT_RULES: EffectRule[] = [
  {
    name: 'source',
    kind: 'untrusted-input',
    pattern: /\b(?:interaction\.options|message\.content|req\.body|request\.body|readJson|untrusted)\b/,
  },
  {
    name: 'sink',
    kind: 'process-exec',
    pattern: /\b(?:execFile|execSync|exec|spawn|spawnSync)\s*\(/,
  },
  {
    name: 'sink',
    kind: 'dynamic-eval',
    pattern: /\b(?:eval|Function)\s*\(/,
  },
  {
    name: 'sink',
    kind: 'fs-write',
    pattern: /\b(?:writeFile|writeFileSync|rm|rmSync|unlink|unlinkSync|mkdir|mkdirSync)\s*\(/,
  },
  {
    name: 'sink',
    kind: 'network-fetch',
    pattern: /\b(?:fetch|fetchFn)\s*\(/,
  },
  {
    name: 'secret',
    kind: 'credential-access',
    pattern:
      /\b(?:process\.env|applyKeystore|GITHUB_TOKEN|OPENBAO|LEDGER_SIGNING_KEY|OPENROUTER_API_KEY|HOOK_TOKEN|HTTP_TOKEN|apiKey|githubToken|ledgerSigningKey)\b/,
  },
];

const PY_EFFECT_RULES: EffectRule[] = [
  { name: 'sink', kind: 'process-exec', pattern: /\b(?:subprocess\.(?:run|Popen|call|check_output)|os\.system)\s*\(/ },
  {
    name: 'sink',
    kind: 'dynamic-eval',
    pattern: /^(?!\s*(?:async\s+)?def\s+).*(?:(?<![.\w])|\bbuiltins\.)(?:eval|exec)\s*\(/,
  },
  { name: 'secret', kind: 'credential-access', pattern: /\b(?:os\.environ|os\.getenv)\b/ },
  { name: 'sink', kind: 'fs-write', pattern: /\bopen\s*\([^)]*['"][wa]/ },
];

const SH_EFFECT_RULES: EffectRule[] = [
  { name: 'sink', kind: 'process-exec', pattern: /\b(?:eval|sudo|docker|ssh|scp|rm\s+-rf)\b/ },
  { name: 'sink', kind: 'network-fetch', pattern: /\b(?:curl|wget)\b/ },
  { name: 'secret', kind: 'credential-access', pattern: /\$\{?[A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD)[A-Z0-9_]*\}?/ },
];

function relPosix(root: string, fullPath: string): string {
  return relative(root, fullPath).split(sep).join('/');
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`));
}

async function collectFiles(
  root: string,
  prefix: string | undefined,
  maxFiles: number,
): Promise<{ files: string[]; skipped: number }> {
  const files: string[] = [];
  let skipped = 0;

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (SKIPPED_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      const rel = relPosix(root, full);
      if (entry.isDirectory()) {
        if (prefix && !rel.startsWith(prefix) && !prefix.startsWith(`${rel}/`)) continue;
        await walk(full);
      } else if (entry.isFile()) {
        if (prefix && !rel.startsWith(prefix)) continue;
        if (files.length >= maxFiles) {
          skipped += 1;
          continue;
        }
        files.push(rel);
      }
    }
  }

  await walk(root);
  return { files, skipped };
}

function detectDialect(filePath: string, firstLine: string): DialectName {
  const ext = extname(filePath).toLowerCase();
  if (TS_EXTENSIONS.has(ext)) return 'ts';
  if (PY_EXTENSIONS.has(ext)) return 'py';
  if (SH_EXTENSIONS.has(ext)) return 'sh';
  if (firstLine.startsWith('#!')) {
    if (/\b(?:python|python3)\b/.test(firstLine)) return 'py';
    if (/\b(?:sh|bash|zsh|dash)\b/.test(firstLine)) return 'sh';
    if (/\b(?:node|tsx|deno|bun)\b/.test(firstLine)) return 'ts';
  }
  return 'doc';
}

async function isAnalyzableSource(filePath: string): Promise<boolean> {
  const file = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(FILE_PROBE_BYTES);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const prefix = buffer.subarray(0, bytesRead);
    if (prefix.includes(0)) return false;
    const firstLine = prefix.toString('utf8').split(/\r\n?|\n/, 1)[0] ?? '';
    return detectDialect(filePath, firstLine) !== 'doc' || GENERIC_CODE_EXTENSIONS.has(extname(filePath).toLowerCase());
  } finally {
    await file.close();
  }
}

/** Strips JS/TS comments and string contents while preserving newlines so line numbers stay exact. */
function maskTsCode(source: string): string {
  const out: string[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < n && source[i] !== '\n') {
        out.push(' ');
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        out.push(source[i] === '\n' ? '\n' : ' ');
        i += 1;
      }
      if (i < n) {
        out.push(' ', ' ');
        i += 2;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      out.push(quote);
      i += 1;
      while (i < n && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < n) {
          out.push(' ', source[i + 1] === '\n' ? '\n' : ' ');
          i += 2;
          continue;
        }
        out.push(source[i] === '\n' ? '\n' : ' ');
        i += 1;
      }
      if (i < n) {
        out.push(quote);
        i += 1;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

function resolveTsImport(fromFile: string, specifier: string, knownFiles: Set<string>): string | null {
  if (!specifier.startsWith('.')) return null;
  const baseDir = posix.dirname(fromFile);
  const raw = posix.normalize(posix.join(baseDir, specifier));
  const candidates = [raw];
  if (raw.endsWith('.js')) {
    const stem = raw.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.js`, `${stem}/index.ts`);
  } else if (raw.endsWith('.mjs')) {
    const stem = raw.slice(0, -4);
    candidates.push(`${stem}.mts`, `${stem}.ts`, `${stem}.mjs`);
  } else {
    candidates.push(`${raw}.ts`, `${raw}.tsx`, `${raw}.js`, `${raw}/index.ts`, `${raw}/index.js`);
  }
  for (const candidate of candidates) {
    if (knownFiles.has(candidate)) return candidate;
  }
  return null;
}

function findBlockEndLine(maskedLines: string[], startIndex: number): number {
  let depth = 0;
  let seenOpen = false;
  for (let i = startIndex; i < maskedLines.length; i += 1) {
    const line = maskedLines[i]!;
    for (let j = 0; j < line.length; j += 1) {
      if (line[j] === '{') {
        depth += 1;
        seenOpen = true;
      } else if (line[j] === '}') {
        depth -= 1;
        if (seenOpen && depth <= 0) return i + 1;
      }
    }
    if (!seenOpen && /;\s*$/.test(line)) return i + 1;
  }
  return Math.min(maskedLines.length, startIndex + 1);
}

interface LowerFileResult {
  fileOp: Operation;
  summary: FileSummary;
  symbols: SymbolEntry[];
}

function lowerTsFile(
  filePath: string,
  source: string,
  bytes: number,
  knownFiles: Set<string>,
): LowerFileResult {
  const rawLines = source.split(/\r\n?|\n/);
  const maskedLines = maskTsCode(source).split(/\r\n?|\n/);
  const ops: Operation[] = [];
  const symbols: SymbolEntry[] = [];
  let ssa = 0;
  let importCount = 0;
  let callCount = 0;
  let effectCount = 0;

  const nextVal = (typeDialect: string, typeName: string) => ({
    id: `%${ssa++}`,
    type: mlirType(typeDialect, typeName),
  });

  // 1. Imports / re-exports (scan raw source for string specifiers, line-by-line + multiline)
  const importRe =
    /(?:^|\n)[ \t]*(?:import|export)\s+(?:type\s+)?([\s\S]{0,400}?)\s+from\s+['"]([^'"]+)['"]|(?:^|\n)[ \t]*import\s+['"]([^'"]+)['"]|\b(?:import|require)\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of source.matchAll(importRe)) {
    const specifier = match[2] ?? match[3] ?? match[4];
    if (!specifier) continue;
    const offset = match.index ?? 0;
    const line = source.slice(0, offset).split('\n').length;
    const resolved = resolveTsImport(filePath, specifier, knownFiles);
    const clause = (match[1] ?? '').trim();
    const names = [...clause.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)]
      .map((item) => item[1]!)
      .filter((name) => !['type', 'as', 'default', 'from'].includes(name))
      .slice(0, 20);
    const isReexport = /^\s*export\b/.test(match[0]);
    const opId = `${filePath}:dep:${importCount}`;
    importCount += 1;
    ops.push(
      createOp({
        id: opId,
        dialect: 'dep',
        name: isReexport ? 'reexport' : 'import',
        symName: specifier,
        attrs: {
          specifier,
          ...(resolved ? { resolved } : { external: !specifier.startsWith('.') }),
          ...(names.length ? { names } : {}),
        },
        loc: { file: filePath, line },
      }),
    );
  }

  // 2. Top-level & class/function declarations + nested calls/effects
  const declPatterns: {
    kind: SymbolEntry['kind'];
    re: RegExp;
  }[] = [
    {
      kind: 'func',
      re: /^(\s*)(export\s+)?(default\s+)?(async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/,
    },
    {
      kind: 'class',
      re: /^(\s*)(export\s+)?(default\s+)?(abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/,
    },
    {
      kind: 'type',
      re: /^(\s*)(export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/,
    },
    {
      kind: 'var',
      re: /^(\s*)(export\s+)(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/,
    },
  ];

  const coveredLines = new Set<number>();
  for (let idx = 0; idx < maskedLines.length; idx += 1) {
    const lineText = maskedLines[idx]!;
    const rawLine = rawLines[idx] ?? '';
    for (const pattern of declPatterns) {
      const match = pattern.re.exec(lineText);
      if (!match) continue;
      const indent = match[1]?.length ?? 0;
      if (indent > 2) break;
      const exported = Boolean(match[2]);
      const symName =
        pattern.kind === 'func' || pattern.kind === 'class' ? match[5]! : match[3]!;
      const lineNum = idx + 1;
      const endLine = findBlockEndLine(maskedLines, idx);
      const isArrowFn =
        pattern.kind === 'var' && /=>/.test(maskedLines.slice(idx, Math.min(idx + 3, maskedLines.length)).join(' '));
      const kind: SymbolEntry['kind'] = isArrowFn ? 'func' : pattern.kind;
      const bodyOps: Operation[] = [];
      let callsTruncated = false;

      if (kind === 'func' || kind === 'class') {
        const seenCalls = new Set<string>();
        for (let b = idx; b < endLine && b < maskedLines.length; b += 1) {
          coveredLines.add(b);
          const bMasked = maskedLines[b]!;
          const bRaw = rawLines[b] ?? '';
          for (const callMatch of bMasked.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
            const callee = callMatch[1]!;
            if (JS_CALL_KEYWORDS.has(callee) || callee === symName) continue;
            const callKey = `${callee}@${b + 1}`;
            if (seenCalls.has(callKey)) continue;
            if (seenCalls.size >= 40) {
              callsTruncated = true;
              continue;
            }
            seenCalls.add(callKey);
            callCount += 1;
            bodyOps.push(
              createOp({
                id: `${filePath}:call:${callCount}`,
                dialect: 'call',
                name: 'invoke',
                symName: callee,
                results: [nextVal('call', 'site')],
                loc: { file: filePath, line: b + 1 },
              }),
            );
          }
          for (const rule of TS_EFFECT_RULES) {
            if (!rule.pattern.test(bRaw)) continue;
            effectCount += 1;
            bodyOps.push(
              createOp({
                id: `${filePath}:eff:${effectCount}`,
                dialect: 'effect',
                name: rule.name,
                attrs: { kind: rule.kind, symbol: symName },
                loc: { file: filePath, line: b + 1 },
              }),
            );
          }
        }
      }

      const opId = `${filePath}:sym:${symbols.length}`;
      const qname = `${filePath}::${symName}`;
      const spanLines = Math.max(1, endLine - lineNum + 1);
      ops.push(
        createOp({
          id: opId,
          dialect: 'sym',
          name: kind,
          symName,
          results: [nextVal('sym', kind)],
          attrs: {
            exported,
            lines: spanLines,
            ...(callsTruncated ? { callsTruncated: true } : {}),
            ...(kind === 'func' && /\basync\b/.test(rawLine) ? { async: true } : {}),
          },
          regions: bodyOps.length > 0 ? [createRegion(bodyOps)] : [],
          loc: { file: filePath, line: lineNum, endLine },
        }),
      );
      symbols.push({
        symName,
        qname,
        kind,
        file: filePath,
        dialect: 'ts',
        exported,
        line: lineNum,
        endLine,
        opId,
        lines: spanLines,
      });
      break;
    }
  }

  // 3. Module-level effects outside declared functions/classes
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    if (coveredLines.has(idx)) continue;
    const rawLine = rawLines[idx]!;
    for (const rule of TS_EFFECT_RULES) {
      if (!rule.pattern.test(rawLine)) continue;
      effectCount += 1;
      ops.push(
        createOp({
          id: `${filePath}:eff:${effectCount}`,
          dialect: 'effect',
          name: rule.name,
          attrs: { kind: rule.kind, scope: 'module' },
          loc: { file: filePath, line: idx + 1 },
        }),
      );
    }
  }

  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  const fileOp = createOp({
    id: `file:${filePath}`,
    dialect: 'ts',
    name: 'file',
    symName: filePath,
    attrs: { lines: rawLines.length, bytes, sha256: hash },
    regions: [createRegion(ops)],
    loc: { file: filePath, line: 1, endLine: rawLines.length },
  });

  return {
    fileOp,
    summary: {
      path: filePath,
      dialect: 'ts',
      lines: rawLines.length,
      bytes,
      imports: importCount,
      symbols: symbols.length,
      calls: callCount,
      effects: effectCount,
    },
    symbols,
  };
}

function normalizePosixParts(baseDir: string, target: string): string {
  const parts = (baseDir && baseDir !== '.' ? `${baseDir}/${target}` : target).split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function resolvePyImport(fromFile: string, specifier: string, knownFiles: Set<string>): string | undefined {
  const dir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '';
  const dotMatch = /^(\.+)(.*)$/.exec(specifier);
  if (dotMatch) {
    const up = Math.max(0, dotMatch[1]!.length - 1);
    const tail = dotMatch[2]!.replace(/\./g, '/');
    const relPrefix = '../'.repeat(up) + tail;
    const base = normalizePosixParts(dir, relPrefix);
    for (const candidate of [`${base}.py`, `${base}/__init__.py`]) {
      if (candidate !== fromFile && knownFiles.has(candidate)) return candidate;
    }
    return undefined;
  }
  const modPath = specifier.replace(/\./g, '/');
  for (const base of [modPath, normalizePosixParts(dir, modPath)]) {
    for (const candidate of [`${base}.py`, `${base}/__init__.py`]) {
      if (candidate !== fromFile && knownFiles.has(candidate)) return candidate;
    }
  }
  return undefined;
}

function resolveShSource(fromFile: string, specifier: string, knownFiles: Set<string>): string | undefined {
  if (specifier.includes('$') || specifier.startsWith('/')) return undefined;
  const dir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '';
  for (const candidate of [normalizePosixParts(dir, specifier), normalizePosixParts('', specifier)]) {
    if (knownFiles.has(candidate)) return candidate;
  }
  return undefined;
}

function lowerPyFile(filePath: string, source: string, bytes: number, knownFiles: Set<string>): LowerFileResult {
  const lines = source.split(/\r\n?|\n/);
  const ops: Operation[] = [];
  const symbols: SymbolEntry[] = [];
  let ssa = 0;
  let importCount = 0;
  let callCount = 0;
  let effectCount = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const fromMatch = /^from\s+([A-Za-z0-9_.]+)\s+import\s+(.+)$/.exec(trimmed);
    const impMatch = /^import\s+([A-Za-z0-9_.,\s]+)$/.exec(trimmed);
    if (fromMatch || impMatch) {
      const specifier = fromMatch ? fromMatch[1]! : impMatch![1]!.split(',')[0]!.trim().split(/\s+/)[0]!;
      const resolved = resolvePyImport(filePath, specifier, knownFiles);
      importCount += 1;
      ops.push(
        createOp({
          id: `${filePath}:dep:${importCount}`,
          dialect: 'dep',
          name: 'import',
          symName: specifier,
          attrs: { specifier, ...(resolved ? { resolved } : {}) },
          loc: { file: filePath, line: idx + 1 },
        }),
      );
      continue;
    }

    const defMatch = /^(\s*)(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(line);
    if (defMatch && (defMatch[1]?.length ?? 0) <= 4) {
      const kind: SymbolEntry['kind'] = defMatch[2] === 'class' ? 'class' : 'func';
      const symName = defMatch[3]!;
      const opId = `${filePath}:sym:${symbols.length}`;
      const exported = !symName.startsWith('_');
      ops.push(
        createOp({
          id: opId,
          dialect: 'sym',
          name: kind,
          symName,
          results: [{ id: `%${ssa++}`, type: mlirType('sym', kind) }],
          attrs: { exported },
          loc: { file: filePath, line: idx + 1 },
        }),
      );
      symbols.push({
        symName,
        qname: `${filePath}::${symName}`,
        kind,
        file: filePath,
        dialect: 'py',
        exported,
        line: idx + 1,
        opId,
        lines: 1,
      });
    }

    for (const callMatch of trimmed.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
      const callee = callMatch[1]!;
      if (PY_CALL_KEYWORDS.has(callee)) continue;
      if (callCount >= 120) break;
      callCount += 1;
      ops.push(
        createOp({
          id: `${filePath}:call:${callCount}`,
          dialect: 'call',
          name: 'invoke',
          symName: callee,
          loc: { file: filePath, line: idx + 1 },
        }),
      );
    }

    for (const rule of PY_EFFECT_RULES) {
      if (!rule.pattern.test(trimmed)) continue;
      effectCount += 1;
      ops.push(
        createOp({
          id: `${filePath}:eff:${effectCount}`,
          dialect: 'effect',
          name: rule.name,
          attrs: { kind: rule.kind },
          loc: { file: filePath, line: idx + 1 },
        }),
      );
    }
  }

  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  const fileOp = createOp({
    id: `file:${filePath}`,
    dialect: 'py',
    name: 'file',
    symName: filePath,
    attrs: { lines: lines.length, bytes, sha256: hash },
    regions: [createRegion(ops)],
    loc: { file: filePath, line: 1, endLine: lines.length },
  });

  return {
    fileOp,
    summary: {
      path: filePath,
      dialect: 'py',
      lines: lines.length,
      bytes,
      imports: importCount,
      symbols: symbols.length,
      calls: callCount,
      effects: effectCount,
    },
    symbols,
  };
}

function lowerShFile(filePath: string, source: string, bytes: number, knownFiles: Set<string>): LowerFileResult {
  const lines = source.split(/\r\n?|\n/);
  const ops: Operation[] = [];
  const symbols: SymbolEntry[] = [];
  let ssa = 0;
  let importCount = 0;
  let effectCount = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const trimmed = lines[idx]!.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const srcMatch = /^(?:source|\.)\s+["']?([^\s"']+)["']?/.exec(trimmed);
    if (srcMatch) {
      const specifier = srcMatch[1]!;
      const resolved = resolveShSource(filePath, specifier, knownFiles);
      importCount += 1;
      ops.push(
        createOp({
          id: `${filePath}:dep:${importCount}`,
          dialect: 'dep',
          name: 'import',
          symName: specifier,
          attrs: { specifier, ...(resolved ? { resolved } : {}) },
          loc: { file: filePath, line: idx + 1 },
        }),
      );
    }

    const fnMatch = /^(?:function\s+)?([A-Za-z_][A-Za-z0-9_-]*)\s*\(\s*\)\s*\{?/.exec(trimmed);
    if (fnMatch) {
      const symName = fnMatch[1]!;
      const opId = `${filePath}:sym:${symbols.length}`;
      ops.push(
        createOp({
          id: opId,
          dialect: 'sym',
          name: 'func',
          symName,
          results: [{ id: `%${ssa++}`, type: mlirType('sym', 'func') }],
          attrs: { exported: true },
          loc: { file: filePath, line: idx + 1 },
        }),
      );
      symbols.push({
        symName,
        qname: `${filePath}::${symName}`,
        kind: 'func',
        file: filePath,
        dialect: 'sh',
        exported: true,
        line: idx + 1,
        opId,
        lines: 1,
      });
    }

    for (const rule of SH_EFFECT_RULES) {
      if (!rule.pattern.test(trimmed)) continue;
      effectCount += 1;
      ops.push(
        createOp({
          id: `${filePath}:eff:${effectCount}`,
          dialect: 'effect',
          name: rule.name,
          attrs: { kind: rule.kind },
          loc: { file: filePath, line: idx + 1 },
        }),
      );
    }
  }

  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  const fileOp = createOp({
    id: `file:${filePath}`,
    dialect: 'sh',
    name: 'file',
    symName: filePath,
    attrs: { lines: lines.length, bytes, sha256: hash },
    regions: [createRegion(ops)],
    loc: { file: filePath, line: 1, endLine: lines.length },
  });

  return {
    fileOp,
    summary: {
      path: filePath,
      dialect: 'sh',
      lines: lines.length,
      bytes,
      imports: importCount,
      symbols: symbols.length,
      calls: 0,
      effects: effectCount,
    },
    symbols,
  };
}

function lowerDocOrGenericFile(filePath: string, source: string, bytes: number): LowerFileResult {
  const lines = source.split(/\r\n?|\n/);
  const ext = extname(filePath).toLowerCase();
  const ops: Operation[] = [];
  const symbols: SymbolEntry[] = [];
  let importCount = 0;

  if (ext === '.json' && posix.basename(filePath) === 'package.json') {
    try {
      const parsed = JSON.parse(source) as Record<string, unknown>;
      for (const section of ['dependencies', 'devDependencies'] as const) {
        const deps = parsed[section];
        if (deps && typeof deps === 'object' && !Array.isArray(deps)) {
          for (const [pkg, version] of Object.entries(deps as Record<string, unknown>).sort()) {
            importCount += 1;
            ops.push(
              createOp({
                id: `${filePath}:dep:${importCount}`,
                dialect: 'dep',
                name: 'pkg',
                symName: pkg,
                attrs: { section, version: String(version) },
                loc: { file: filePath, line: 1 },
              }),
            );
          }
        }
      }
      const scripts = parsed.scripts;
      if (scripts && typeof scripts === 'object' && !Array.isArray(scripts)) {
        for (const [name, cmd] of Object.entries(scripts as Record<string, unknown>).sort()) {
          const opId = `${filePath}:sym:${symbols.length}`;
          ops.push(
            createOp({
              id: opId,
              dialect: 'sym',
              name: 'script',
              symName: name,
              attrs: { command: String(cmd) },
              loc: { file: filePath, line: 1 },
            }),
          );
          symbols.push({
            symName: name,
            qname: `${filePath}::${name}`,
            kind: 'script',
            file: filePath,
            dialect: 'doc',
            exported: true,
            line: 1,
            opId,
            lines: 1,
          });
        }
      }
    } catch {}
  } else if (ext === '.md') {
    for (let idx = 0; idx < lines.length; idx += 1) {
      const heading = /^(#{1,4})\s+(.+?)\s*$/.exec(lines[idx]!);
      if (!heading) continue;
      const title = heading[2]!.slice(0, 80);
      const opId = `${filePath}:sym:${symbols.length}`;
      ops.push(
        createOp({
          id: opId,
          dialect: 'doc',
          name: 'section',
          symName: title,
          attrs: { level: heading[1]!.length },
          loc: { file: filePath, line: idx + 1 },
        }),
      );
      symbols.push({
        symName: title,
        qname: `${filePath}::${title}`,
        kind: 'section',
        file: filePath,
        dialect: 'doc',
        exported: true,
        line: idx + 1,
        opId,
        lines: 1,
      });
    }
  } else {
    // Generic code fallback (Lean, Rust, Go, etc.)
    for (let idx = 0; idx < lines.length; idx += 1) {
      const trimmed = lines[idx]!.trim();
      const imp = /^(?:import|use|mod)\s+([A-Za-z0-9_.:/-]+)/.exec(trimmed);
      if (imp) {
        importCount += 1;
        ops.push(
          createOp({
            id: `${filePath}:dep:${importCount}`,
            dialect: 'dep',
            name: 'import',
            symName: imp[1]!,
            attrs: { specifier: imp[1]! },
            loc: { file: filePath, line: idx + 1 },
          }),
        );
      }
      const decl = /^(?:pub\s+)?(?:def|theorem|lemma|structure|fn|func|struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(
        trimmed,
      );
      if (decl) {
        const symName = decl[1]!;
        const opId = `${filePath}:sym:${symbols.length}`;
        ops.push(
          createOp({
            id: opId,
            dialect: 'sym',
            name: 'func',
            symName,
            attrs: { exported: true },
            loc: { file: filePath, line: idx + 1 },
          }),
        );
        symbols.push({
          symName,
          qname: `${filePath}::${symName}`,
          kind: 'func',
          file: filePath,
          dialect: 'doc',
          exported: true,
          line: idx + 1,
          opId,
          lines: 1,
        });
      }
    }
  }

  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  const fileOp = createOp({
    id: `file:${filePath}`,
    dialect: 'doc',
    name: 'file',
    symName: filePath,
    attrs: { lines: lines.length, bytes, ext: ext || 'none', sha256: hash },
    regions: [createRegion(ops)],
    loc: { file: filePath, line: 1, endLine: lines.length },
  });

  return {
    fileOp,
    summary: {
      path: filePath,
      dialect: 'doc',
      lines: lines.length,
      bytes,
      imports: importCount,
      symbols: symbols.length,
      calls: 0,
      effects: 0,
    },
    symbols,
  };
}

export async function lowerRepository(rootDir: string, options: LowerOptions = {}): Promise<ModuleOp> {
  const realRoot = await realpath(resolve(rootDir));
  const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
  const maxFileBytes = Math.max(1024, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
  const prefix = options.pathPrefix?.replace(/^\/+|\/+$/g, '') || undefined;

  const collected = await collectFiles(realRoot, prefix, maxFiles);
  const knownFiles = new Set(collected.files);
  const fileOps: Operation[] = [];
  const files: FileSummary[] = [];
  const symbols: Record<string, SymbolEntry> = {};
  const dialects: Record<string, number> = {};
  let skippedFiles = collected.skipped;
  let truncated = collected.skipped > 0;
  let totalLines = 0;
  let totalBytes = 0;
  let totalImports = 0;
  let totalCalls = 0;
  let totalEffects = 0;

  for (const relPath of collected.files) {
    const absPath = resolve(realRoot, relPath);
    if (!isWithin(realRoot, absPath)) {
      skippedFiles += 1;
      truncated = true;
      continue;
    }
    let info;
    try {
      info = await lstat(absPath);
    } catch {
      skippedFiles += 1;
      truncated = true;
      continue;
    }
    if (!info.isFile() || info.isSymbolicLink()) {
      skippedFiles += 1;
      truncated = true;
      continue;
    }
    if (info.size > maxFileBytes) {
      skippedFiles += 1;
      if (!truncated && await isAnalyzableSource(absPath)) truncated = true;
      continue;
    }
    const raw = await readFile(absPath);
    if (raw.subarray(0, FILE_PROBE_BYTES).includes(0)) {
      skippedFiles += 1;
      continue;
    }
    const text = raw.toString('utf8');
    const firstLine = text.split(/\r\n?|\n/, 1)[0] ?? '';
    const dialect = detectDialect(relPath, firstLine);

    const lowered =
      dialect === 'ts'
        ? lowerTsFile(relPath, text, raw.byteLength, knownFiles)
        : dialect === 'py'
          ? lowerPyFile(relPath, text, raw.byteLength, knownFiles)
          : dialect === 'sh'
            ? lowerShFile(relPath, text, raw.byteLength, knownFiles)
            : lowerDocOrGenericFile(relPath, text, raw.byteLength);

    fileOps.push(lowered.fileOp);
    files.push(lowered.summary);
    dialects[dialect] = (dialects[dialect] ?? 0) + 1;
    totalLines += lowered.summary.lines;
    totalBytes += lowered.summary.bytes;
    totalImports += lowered.summary.imports;
    totalCalls += lowered.summary.calls;
    totalEffects += lowered.summary.effects;
    for (const sym of lowered.symbols) {
      symbols[sym.qname] = sym;
    }
  }

  let totalOps = 1;
  const countOps = (op: Operation): number => {
    const { file } = op.loc;
    if (op.attrs.callsTruncated === true && !file.startsWith('test/') && !file.endsWith('.test.ts')) {
      truncated = true;
    }
    let n = 1;
    for (const region of op.regions) {
      for (const block of region.blocks) {
        for (const child of block.ops) n += countOps(child);
      }
    }
    return n;
  };
  for (const op of fileOps) totalOps += countOps(op);

  const moduleName = options.name ?? (posix.basename(realRoot) || 'repo');
  const root = createOp({
    id: `module:${moduleName}`,
    dialect: 'builtin',
    name: 'module',
    symName: moduleName,
    attrs: {
      files: files.length,
      ops: totalOps,
      symbols: Object.keys(symbols).length,
    },
    regions: [createRegion(fileOps)],
    loc: { file: '.', line: 1 },
  });

  return {
    name: moduleName,
    root,
    symbols,
    files,
    stats: {
      files: files.length,
      skippedFiles,
      truncated,
      totalLines,
      totalBytes,
      ops: totalOps,
      symbols: Object.keys(symbols).length,
      imports: totalImports,
      calls: totalCalls,
      effects: totalEffects,
      dialects,
    },
  };
}

import { normalizeGitHubPath } from './github.js';

export class PatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PatchError';
  }
}

export type FileMode = '100644' | '100755';

export interface HunkLine {
  kind: 'context' | 'add' | 'del';
  text: string;
}

export interface Hunk {
  oldStart: number;
  lines: HunkLine[];
  noNewline: boolean;
}

export interface FileEdit {
  path: string;
  oldPath: string | null;
  kind: 'add' | 'modify' | 'delete' | 'rename';
  mode: FileMode;
  hunks: Hunk[];
}

const MAX_PATCH_CHARS = 400_000;
const MAX_FILES = 30;

function unquote(raw: string): string {
  const token = (raw.split('\t')[0] ?? '').trim();
  if (token.startsWith('"') && token.endsWith('"') && token.length >= 2) {
    return token.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return token;
}

function asRepoPath(raw: string): string {
  const stripped = unquote(raw).replace(/^[ab]\//, '');
  const path = normalizeGitHubPath(stripped);
  if (!path) throw new PatchError(`invalid path: ${raw.trim()}`);
  return path;
}

function diffPath(raw: string): string | null {
  const token = unquote(raw);
  if (token === '/dev/null') return null;
  return asRepoPath(token);
}

function parseHunkHeader(line: string): Hunk {
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
  if (!match) throw new PatchError(`bad hunk header: ${line}`);
  return { oldStart: Number(match[1]), lines: [], noNewline: false };
}

export function parseUnifiedDiff(patch: string): FileEdit[] {
  if (typeof patch !== 'string' || !patch.trim()) throw new PatchError('empty patch');
  if (patch.length > MAX_PATCH_CHARS) throw new PatchError(`patch exceeds ${MAX_PATCH_CHARS} characters`);
  const lines = patch.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const edits: FileEdit[] = [];
  let cur: FileEdit | null = null;
  let hunk: Hunk | null = null;

  const flushHunk = () => {
    if (hunk && cur) cur.hunks.push(hunk);
    hunk = null;
  };
  const flushFile = () => {
    flushHunk();
    if (cur) edits.push(cur);
    cur = null;
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flushFile();
      cur = { path: '', oldPath: null, kind: 'modify', mode: '100644', hunks: [] };
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('new file mode ')) {
      cur.kind = 'add';
      if (line.endsWith('100755')) cur.mode = '100755';
      continue;
    }
    if (line.startsWith('deleted file mode ')) {
      cur.kind = 'delete';
      continue;
    }
    if (line.startsWith('new mode ') && line.endsWith('100755')) {
      cur.mode = '100755';
      continue;
    }
    if (line.startsWith('rename from ')) {
      cur.oldPath = asRepoPath(line.slice('rename from '.length));
      cur.kind = 'rename';
      continue;
    }
    if (line.startsWith('rename to ')) {
      cur.path = asRepoPath(line.slice('rename to '.length));
      cur.kind = 'rename';
      continue;
    }
    if (line.startsWith('--- ')) {
      cur.oldPath = diffPath(line.slice(4));
      if (cur.oldPath === null) cur.kind = 'add';
      continue;
    }
    if (line.startsWith('+++ ')) {
      const next = diffPath(line.slice(4));
      if (next === null) {
        cur.kind = 'delete';
        if (!cur.path && cur.oldPath) cur.path = cur.oldPath;
      } else {
        cur.path = next;
        if (cur.oldPath === null && cur.kind !== 'rename') cur.kind = 'add';
      }
      continue;
    }
    if (line.startsWith('@@')) {
      flushHunk();
      hunk = parseHunkHeader(line);
      continue;
    }
    if (!hunk) continue;
    if (line.startsWith('\\')) {
      hunk.noNewline = true;
      continue;
    }
    if (line.startsWith('+')) {
      hunk.lines.push({ kind: 'add', text: line.slice(1) });
      continue;
    }
    if (line.startsWith('-')) {
      hunk.lines.push({ kind: 'del', text: line.slice(1) });
      continue;
    }
    if (line.startsWith(' ') || line === '') {
      hunk.lines.push({ kind: 'context', text: line === '' ? '' : line.slice(1) });
    }
  }
  flushFile();
  if (edits.length === 0) throw new PatchError('patch contains no files');
  if (edits.length > MAX_FILES) throw new PatchError(`patch exceeds ${MAX_FILES} files`);
  for (const edit of edits) {
    if (edit.kind === 'delete') {
      edit.path = edit.path || edit.oldPath || '';
      edit.oldPath = edit.oldPath ?? edit.path;
    }
    if (!edit.path) throw new PatchError('patch file missing path');
    if (edit.oldPath && edit.path !== edit.oldPath && edit.kind !== 'delete' && edit.kind !== 'add') {
      edit.kind = 'rename';
    }
  }
  return edits;
}

function splitLines(text: string): { lines: string[]; newlineAtEof: boolean } {
  if (text === '') return { lines: [], newlineAtEof: true };
  const newlineAtEof = text.endsWith('\n');
  const body = newlineAtEof ? text.slice(0, -1) : text;
  return { lines: body === '' ? [] : body.split('\n'), newlineAtEof };
}

function joinLines(lines: string[], newlineAtEof: boolean): string {
  if (lines.length === 0) return newlineAtEof ? '\n' : '';
  return lines.join('\n') + (newlineAtEof ? '\n' : '');
}

export function applyHunks(source: string, hunks: Hunk[]): string {
  const { lines, newlineAtEof } = splitLines(source);
  const out: string[] = [];
  let cursor = 0;
  let eof = newlineAtEof;
  for (const hunk of hunks) {
    const start = hunk.oldStart === 0 ? 0 : hunk.oldStart - 1;
    if (start < cursor || start > lines.length) {
      throw new PatchError(`hunk starts at ${hunk.oldStart} outside the file`);
    }
    out.push(...lines.slice(cursor, start));
    let index = start;
    for (const row of hunk.lines) {
      if (row.kind === 'add') {
        out.push(row.text);
        continue;
      }
      if (lines[index] !== row.text) {
        throw new PatchError(
          `context mismatch at line ${index + 1}: expected ${JSON.stringify(row.text)} got ${JSON.stringify(lines[index] ?? '<eof>')}`,
        );
      }
      if (row.kind === 'context') out.push(row.text);
      index += 1;
    }
    if (hunk.noNewline) eof = false;
    cursor = index;
  }
  out.push(...lines.slice(cursor));
  return joinLines(out, eof);
}

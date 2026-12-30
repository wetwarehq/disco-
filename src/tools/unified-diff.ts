export interface HunkLine {
  op: ' ' | '-' | '+';
  text: string;
}

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: HunkLine[];
  oldNoNewline?: boolean;
  newNoNewline?: boolean;
}

export interface FilePatch {
  path: string;
  kind: 'modify' | 'add' | 'delete';
  hunks: Hunk[];
  newMode?: '100644' | '100755';
  oldMode?: string;
  crlf?: boolean;
}

function parsePath(value: string, prefix: 'a/' | 'b/'): string | null {
  const path = value.split('\t', 1)[0]!.trim();
  if (path === '/dev/null') return null;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function withoutTrailingCarriageReturn(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

export function parseUnifiedDiff(patch: string): FilePatch[] {
  const lines = patch.split('\n');
  const newlineTerminatedLines = lines.length - 1;
  const crlfLines = lines.slice(0, newlineTerminatedLines).filter((line) => line.endsWith('\r')).length;
  const patchCrlf = newlineTerminatedLines > 0 && crlfLines * 2 >= newlineTerminatedLines;
  const files: FilePatch[] = [];
  const seen = new Set<string>();
  let i = 0;
  let sawDiffHeader = false;
  let pendingNewMode: '100644' | '100755' | undefined;
  let pendingOldMode: string | undefined;

  while (i < lines.length) {
    const line = withoutTrailingCarriageReturn(lines[i]!);
    if (!line) {
      i += 1;
      continue;
    }
    if (/^(?:rename from|rename to|copy from|copy to) /.test(line)) {
      throw new Error('renames and copies are not supported');
    }
    if (line === 'GIT binary patch' || line.startsWith('Binary files ')) {
      throw new Error('binary patches are not supported');
    }
    if (line.startsWith('diff --git ')) {
      sawDiffHeader = true;
      pendingNewMode = undefined;
      pendingOldMode = undefined;
      i += 1;
      let modeChange = false;
      while (i < lines.length && !lines[i]!.startsWith('--- ') && !lines[i]!.startsWith('diff --git ')) {
        const metadata = withoutTrailingCarriageReturn(lines[i]!);
        if (/^(?:rename from|rename to|copy from|copy to) /.test(metadata)) {
          throw new Error('renames and copies are not supported');
        }
        if (metadata === 'GIT binary patch' || metadata.startsWith('Binary files ')) {
          throw new Error('binary patches are not supported');
        }
        const newMode = /^(?:new mode|new file mode) (.+)$/.exec(metadata);
        const oldMode = /^old mode (.+)$/.exec(metadata);
        if (newMode) {
          const mode = newMode[1];
          if (mode !== '100644' && mode !== '100755') throw new Error('unsupported file mode');
          pendingNewMode = mode;
          modeChange = true;
        }
        if (oldMode) {
          pendingOldMode = oldMode[1];
          modeChange = true;
        }
        if (/^deleted file mode /.test(metadata)) modeChange = true;
        i += 1;
      }
      if (modeChange && !withoutTrailingCarriageReturn(lines[i] ?? '').startsWith('--- ')) {
        throw new Error('mode-change-only patches are not supported');
      }
      continue;
    }
    if (!line.startsWith('--- ')) {
      if (/^(?:old mode|new mode|new file mode|deleted file mode) /.test(line)) {
        throw new Error('mode-change-only patches are not supported');
      }
      i += 1;
      continue;
    }

    const oldPath = parsePath(line.slice(4), 'a/');
    i += 1;
    if (i >= lines.length || !lines[i]!.startsWith('+++ ')) {
      throw new Error('malformed unified diff: missing +++ file header');
    }
    const newPath = parsePath(lines[i]!.slice(4), 'b/');
    i += 1;
    if (oldPath === null && newPath === null) {
      throw new Error('malformed unified diff: both paths are /dev/null');
    }
    if (oldPath !== null && newPath !== null && oldPath !== newPath) {
      throw new Error('renames are not supported');
    }
    const path = newPath ?? oldPath!;
    if (!path) throw new Error('malformed unified diff: empty path');
    if (seen.has(path)) throw new Error(`file appears more than once: ${path}`);
    seen.add(path);
    const hunks: Hunk[] = [];

    while (i < lines.length) {
      const hunkLine = withoutTrailingCarriageReturn(lines[i]!);
      if (hunkLine.startsWith('diff --git ') || hunkLine.startsWith('--- ')) break;
      if (!hunkLine.startsWith('@@ ')) {
        if (
          hunkLine === 'GIT binary patch' ||
          hunkLine.startsWith('Binary files ') ||
          /^(?:rename from|rename to|copy from|copy to) /.test(hunkLine)
        ) {
          if (hunkLine === 'GIT binary patch' || hunkLine.startsWith('Binary files ')) {
            throw new Error('binary patches are not supported');
          }
          throw new Error('renames and copies are not supported');
        }
        if (/^(?:old mode|new mode|new file mode|deleted file mode) /.test(hunkLine)) {
          throw new Error('mode-change-only patches are not supported');
        }
        if (hunkLine === '') {
          i += 1;
          continue;
        }
        throw new Error('malformed unified diff: expected hunk header');
      }
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(hunkLine);
      if (!match) throw new Error('malformed hunk header');
      const hunk: Hunk = {
        oldStart: Number(match[1]),
        oldLines: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]),
        newLines: match[4] === undefined ? 1 : Number(match[4]),
        lines: [],
      };
      i += 1;
      let oldCount = 0;
      let newCount = 0;
      while (
        i < lines.length &&
        (oldCount < hunk.oldLines ||
          newCount < hunk.newLines ||
          withoutTrailingCarriageReturn(lines[i]!) === '\\ No newline at end of file')
      ) {
        const content = lines[i]!;
        const markerContent = withoutTrailingCarriageReturn(content);
        if (markerContent === '' && oldCount < hunk.oldLines && newCount < hunk.newLines) {
          hunk.lines.push({ op: ' ', text: '' });
          oldCount += 1;
          newCount += 1;
          i += 1;
          continue;
        }
        if (markerContent === '\\ No newline at end of file') {
          const previous = hunk.lines.at(-1);
          if (!previous) throw new Error('malformed unified diff: misplaced no-newline marker');
          if (previous.op !== '+') hunk.oldNoNewline = true;
          if (previous.op !== '-') hunk.newNoNewline = true;
          i += 1;
          continue;
        }
        const op = content[0];
        if (op !== ' ' && op !== '-' && op !== '+') {
          throw new Error('hunk line counts do not match the header');
        }
        const text = content.slice(1);
        hunk.lines.push({ op, text: patchCrlf ? withoutTrailingCarriageReturn(text) : text });
        if (op !== '+') oldCount += 1;
        if (op !== '-') newCount += 1;
        if (oldCount > hunk.oldLines || newCount > hunk.newLines) {
          throw new Error('hunk line counts do not match the header');
        }
        i += 1;
      }
      if (oldCount !== hunk.oldLines || newCount !== hunk.newLines) {
        throw new Error('hunk line counts do not match the header');
      }
      hunks.push(hunk);
    }
    if (hunks.length === 0) {
      throw new Error(sawDiffHeader ? 'mode-change-only patches are not supported' : 'file patch has no hunks');
    }
    files.push({
      path,
      kind: oldPath === null ? 'add' : newPath === null ? 'delete' : 'modify',
      hunks,
      ...(pendingNewMode ? { newMode: pendingNewMode } : {}),
      ...(pendingOldMode ? { oldMode: pendingOldMode } : {}),
      ...(patchCrlf ? { crlf: true } : {}),
    });
    pendingNewMode = undefined;
    pendingOldMode = undefined;
  }

  if (files.length === 0) throw new Error('unified diff contains no files');
  return files;
}

function splitContent(content: string): {
  lines: string[];
  trailingNewline: boolean;
  crlfDominant: boolean;
} {
  const trailingNewline = content.endsWith('\n');
  const lines = content === '' ? [] : content.split('\n');
  if (trailingNewline) lines.pop();
  const newlineCount = (content.match(/\n/g) ?? []).length;
  const crlfCount = lines.slice(0, newlineCount).filter((line) => line.endsWith('\r')).length;
  return { lines, trailingNewline, crlfDominant: newlineCount > 0 && crlfCount * 2 >= newlineCount };
}

function matchesAt(lines: string[], expected: string[], at: number): boolean {
  return expected.every((line, offset) => {
    const index = at + offset;
    return (
      index < lines.length &&
      withoutTrailingCarriageReturn(lines[index]!) === withoutTrailingCarriageReturn(line)
    );
  });
}

export function applyFilePatch(original: string | null, fp: FilePatch): string | null {
  if (fp.kind === 'add' && original !== null) {
    throw new Error(`file already exists: ${fp.path}`);
  }
  if (fp.kind !== 'add' && original === null) {
    throw new Error(`file does not exist: ${fp.path}`);
  }
  const content = original ?? '';
  const { lines: source, trailingNewline, crlfDominant } = splitContent(content);
  let result = [...source];
  let delta = 0;
  let previousEnd = 0;
  let outputTrailingNewline = original === null ? true : trailingNewline;

  for (let index = 0; index < fp.hunks.length; index += 1) {
    const hunk = fp.hunks[index]!;
    const oldBlock = hunk.lines.filter((line) => line.op !== '+').map((line) => line.text);
    if (fp.kind === 'delete' && (fp.hunks.length !== 1 || oldBlock.length !== source.length)) {
      throw new Error(`hunk ${index + 1} of ${fp.path} does not apply`);
    }
    const stated = Math.max(0, hunk.oldLines === 0 ? hunk.oldStart + delta : hunk.oldStart - 1 + delta);
    let position = -1;
    if (stated >= previousEnd && stated <= result.length && matchesAt(result, oldBlock, stated)) {
      position = stated;
    } else if (oldBlock.length > 0) {
      for (let distance = 1; distance <= Math.max(stated, result.length - stated) + 1; distance += 1) {
        const before = stated - distance;
        const after = stated + distance;
        if (before >= previousEnd && before >= 0 && matchesAt(result, oldBlock, before)) {
          position = before;
          break;
        }
        if (after >= previousEnd && after <= result.length && matchesAt(result, oldBlock, after)) {
          position = after;
          break;
        }
      }
    }
    if (position < 0) throw new Error(`hunk ${index + 1} of ${fp.path} does not apply`);
    let lastNewSideLine = -1;
    hunk.lines.forEach((line, lineIndex) => {
      if (line.op !== '-') lastNewSideLine = lineIndex;
    });
    const newBlock: string[] = [];
    let oldOffset = 0;
    for (let lineIndex = 0; lineIndex < hunk.lines.length; lineIndex += 1) {
      const line = hunk.lines[lineIndex]!;
      if (line.op === ' ') {
        newBlock.push(result[position + oldOffset]!);
        oldOffset += 1;
      } else if (line.op === '-') {
        oldOffset += 1;
      } else {
        const isFinalNoNewlineLine = hunk.newNoNewline && lineIndex === lastNewSideLine;
        const addCarriageReturn =
          !isFinalNoNewlineLine &&
          !line.text.endsWith('\r') &&
          ((original !== null && crlfDominant) || (original === null && fp.crlf === true));
        newBlock.push(
          addCarriageReturn ? `${line.text}\r` : line.text,
        );
      }
    }
    result.splice(position, oldBlock.length, ...newBlock);
    delta += newBlock.length - oldBlock.length;
    previousEnd = position + newBlock.length;
    if (hunk.newNoNewline) outputTrailingNewline = false;
    else if (hunk.oldNoNewline) outputTrailingNewline = true;
  }

  if (fp.kind === 'delete') {
    if (result.length !== 0) throw new Error(`hunk 1 of ${fp.path} does not apply`);
    return null;
  }
  const joined = result.join('\n');
  return outputTrailingNewline && result.length > 0 ? `${joined}\n` : joined;
}

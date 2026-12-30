import { describe, expect, it } from 'vitest';
import { applyFilePatch, parseUnifiedDiff } from '../src/tools/unified-diff.js';

describe('unified diff', () => {
  it('applies a modification with context', () => {
    const [file] = parseUnifiedDiff(
      '--- a/file.txt\n+++ b/file.txt\n@@ -1,3 +1,3 @@\n one\n-old\n+new\n three',
    );
    expect(applyFilePatch('one\nold\nthree\n', file!)).toBe('one\nnew\nthree\n');
  });

  it('accepts an empty line as blank context inside a hunk', () => {
    const [file] = parseUnifiedDiff('--- a/file.txt\n+++ b/file.txt\n@@ -1,3 +1,3 @@\n top\n\n-old\n+new');
    expect(applyFilePatch('top\n\nold\n', file!)).toBe('top\n\nnew\n');
  });

  it('finds the nearest exact match when the stated position is wrong', () => {
    const [file] = parseUnifiedDiff('--- a/file.txt\n+++ b/file.txt\n@@ -5 +5 @@\n-old\n+new');
    expect(applyFilePatch('old\nkeep\n', file!)).toBe('new\nkeep\n');
  });

  it('uses zero-context hunk positions for middle and top insertions', () => {
    const [middle] = parseUnifiedDiff('--- a/file.txt\n+++ b/file.txt\n@@ -2,0 +3,1 @@\n+X');
    expect(applyFilePatch('a\nb\nc\n', middle!)).toBe('a\nb\nX\nc\n');

    const [top] = parseUnifiedDiff('--- a/file.txt\n+++ b/file.txt\n@@ -0,0 +1,1 @@\n+X');
    expect(applyFilePatch('a\nb\n', top!)).toBe('X\na\nb\n');
  });

  it('applies two hunks with a cumulative offset', () => {
    const [file] = parseUnifiedDiff(
      '--- a/file.txt\n+++ b/file.txt\n@@ -1 +1,2 @@\n one\n+added\n@@ -3 +4 @@\n-three\n+last',
    );
    expect(applyFilePatch('one\ntwo\nthree\n', file!)).toBe('one\nadded\ntwo\nlast\n');
  });

  it('adds and deletes files', () => {
    const [added] = parseUnifiedDiff('--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+new');
    expect(added?.kind).toBe('add');
    expect(applyFilePatch(null, added!)).toBe('new\n');

    const [deleted] = parseUnifiedDiff('--- a/old.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-old');
    expect(deleted?.kind).toBe('delete');
    expect(applyFilePatch('old', deleted!)).toBeNull();
  });

  it('parses executable file modes and rejects unsupported modes', () => {
    const [executable] = parseUnifiedDiff(
      'diff --git a/run.sh b/run.sh\nnew file mode 100755\n--- /dev/null\n+++ b/run.sh\n@@ -0,0 +1 @@\n+echo run',
    );
    expect(executable?.newMode).toBe('100755');
    expect(executable?.oldMode).toBeUndefined();
    expect(() =>
      parseUnifiedDiff(
        'diff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+target',
      ),
    ).toThrow('unsupported file mode');
  });

  it('preserves CRLF line endings', () => {
    const [file] = parseUnifiedDiff('--- a/file.txt\n+++ b/file.txt\n@@ -1,2 +1,2 @@\n one\n-old\n+new');
    expect(applyFilePatch('one\r\nold\r\n', file!)).toBe('one\r\nnew\r\n');
  });

  it('preserves mixed line endings on untouched context lines', () => {
    const [file] = parseUnifiedDiff('--- a/file.txt\n+++ b/file.txt\n@@ -2,2 +2,2 @@\n b\n-c\n+C');
    expect(applyFilePatch('a\r\nb\nc\r\n', file!)).toBe('a\r\nb\nC\r\n');
  });

  it('adds CRLF to additions when patching a CRLF-dominant file with an LF diff', () => {
    const [file] = parseUnifiedDiff('--- a/file.txt\n+++ b/file.txt\n@@ -1,2 +1,2 @@\n a\n-b\n+B');
    expect(applyFilePatch('a\r\nb\r\n', file!)).toBe('a\r\nB\r\n');
  });

  it('normalizes a CRLF-transported patch when editing an LF file', () => {
    const [file] = parseUnifiedDiff(
      '--- a/file.txt\r\n+++ b/file.txt\r\n@@ -1,2 +1,2 @@\r\n a\r\n-b\r\n+B\r\n',
    );
    expect(file?.crlf).toBe(true);
    expect(applyFilePatch('a\nb\n', file!)).toBe('a\nB\n');
  });

  it('keeps content CRLF in a normal LF-transported git diff', () => {
    const [file] = parseUnifiedDiff(
      'diff --git a/file.txt b/file.txt\nindex 1234567..abcdef0 100644\n--- a/file.txt\n+++ b/file.txt\n@@ -1,2 +1,2 @@\n one\r\n-old\r\n+new\r\n',
    );
    expect(file?.crlf).toBeUndefined();
    expect(applyFilePatch('one\r\nold\r\n', file!)).toBe('one\r\nnew\r\n');
  });

  it('detects transport from headers, not CRLF-heavy content', () => {
    const files = parseUnifiedDiff(
      '--- a/win.txt\n+++ b/win.txt\n@@ -1,3 +1,3 @@\n a\r\n-b\r\n+B\r\n c\r\n' +
        '--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,1 @@\n+lf\n',
    );
    expect(files.every((file) => file.crlf === undefined)).toBe(true);
    expect(applyFilePatch('a\r\nb\r\nc\r\n', files[0]!)).toBe('a\r\nB\r\nc\r\n');
    expect(applyFilePatch(null, files[1]!)).toBe('lf\n');
  });

  it('preserves CRLF written in a new-file CRLF-transported diff', () => {
    const [file] = parseUnifiedDiff(
      '--- /dev/null\r\n+++ b/new.txt\r\n@@ -0,0 +1,2 @@\r\n+first\r\n+second\r\n',
    );
    expect(file?.crlf).toBe(true);
    expect(applyFilePatch(null, file!)).toBe('first\r\nsecond\r\n');
  });

  it('uses no-newline markers to adjust trailing newline state', () => {
    const [addsNewline] = parseUnifiedDiff(
      '--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new',
    );
    expect(applyFilePatch('old', addsNewline!)).toBe('new\n');

    const [removesNewline] = parseUnifiedDiff(
      '--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new\n\\ No newline at end of file',
    );
    expect(applyFilePatch('old\n', removesNewline!)).toBe('new');
  });

  it('does not append a carriage return to a final line without a newline', () => {
    const [file] = parseUnifiedDiff(
      '--- a/file.txt\n+++ b/file.txt\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+B\n\\ No newline at end of file',
    );
    expect(applyFilePatch('a\r\nb', file!)).toBe('a\r\nB');
  });

  it('rejects mismatched context', () => {
    const [file] = parseUnifiedDiff('--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-expected\n+new');
    expect(() => applyFilePatch('actual\n', file!)).toThrow('hunk 1 of file.txt does not apply');
  });

  it('rejects context lines that extend past end of file', () => {
    const [file] = parseUnifiedDiff('--- a/file.txt\n+++ b/file.txt\n@@ -1,2 +1,2 @@\n a\n\n');
    expect(() => applyFilePatch('a', file!)).toThrow('hunk 1 of file.txt does not apply');
  });

  it('rejects renames, binary patches, and line-count mismatches', () => {
    expect(() => parseUnifiedDiff('diff --git a/a b/b\nsimilarity index 100%\nrename from a\nrename to b')).toThrow(
      'renames and copies are not supported',
    );
    expect(() => parseUnifiedDiff('GIT binary patch')).toThrow('binary patches are not supported');
    expect(() => parseUnifiedDiff('--- a/file\n+++ b/file\n@@ -1,2 +1,1 @@\n-old\n+new')).toThrow(
      'hunk line counts do not match the header',
    );
    expect(() => parseUnifiedDiff('diff --git a/file b/file\nold mode 100644\nnew mode 100755')).toThrow(
      'mode-change-only patches are not supported',
    );
  });
});

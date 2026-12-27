import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoTools } from '../src/tools/repo-tools.js';

function runGit(root: string, args: string[]): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'git',
      args,
      {
        cwd: root,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: root,
          GIT_TERMINAL_PROMPT: '0',
        },
        timeout: 10_000,
      },
      (error) => {
        if (error) rejectPromise(error);
        else resolvePromise();
      },
    );
  });
}

describe('repository grep with git', () => {
  it(
    'handles a catastrophic-backtracking pattern on a long line without blocking',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'repo-tools-grep-regex-'));
      try {
        await runGit(root, ['init', '--quiet']);
        await writeFile(join(root, 'slow.txt'), `${'a'.repeat(50_000)}b\n`);
        await writeFile(join(root, 'source.ts'), 'needle\n');
        await writeFile(join(root, 'binary.dat'), Buffer.from('needle\0hidden'));
        await mkdir(join(root, 'node_modules'));
        await writeFile(join(root, 'node_modules', 'hidden.txt'), 'needle\n');
        await runGit(root, ['add', '--', 'slow.txt', 'source.ts', 'binary.dat', 'node_modules/hidden.txt']);

        let timerFired = false;
        const timer = setTimeout(() => {
          timerFired = true;
        }, 20);
        const started = performance.now();
        const grep = repoTools(root).find((candidate) => candidate.name === 'grep')!;
        const result = await grep.execute({ pattern: '(a+)+$' });
        clearTimeout(timer);

        expect(result).toBe('grep timed out');
        expect(timerFired).toBe(true);
        expect(performance.now() - started).toBeLessThan(12_000);
        await expect(grep.execute({ pattern: 'needle' })).resolves.toBe('source.ts:1: needle');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it('keeps 200 complete matches when the grep output buffer fills', async () => {
    const root = await mkdtemp(join(tmpdir(), 'repo-tools-grep-buffer-'));
    const files = Array.from(
      { length: 400 },
      (_, index) => `file-${String(index).padStart(3, '0')}.txt`,
    );
    try {
      await runGit(root, ['init', '--quiet']);
      await Promise.all(files.map((file) => writeFile(join(root, file), 'x\n')));
      await runGit(root, ['add', '--', ...files]);

      const grep = repoTools(root, undefined, { grepMaxBufferBytes: 4_096 }).find(
        (candidate) => candidate.name === 'grep',
      )!;
      const result = await grep.execute({ pattern: 'x' });

      const matches = result.split('\n');
      expect(matches).toHaveLength(200);
      expect(matches[0]).toBe('file-000.txt:1: x');
      expect(matches[199]).toBe('file-199.txt:1: x');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

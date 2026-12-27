import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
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

describe('repository Git configuration isolation', () => {
  it('ignores a checkout-level global config that would run an fsmonitor command', async () => {
    const root = await mkdtemp(join(tmpdir(), 'repo-tools-grep-config-'));
    const marker = join(root, 'marker');
    const fsmonitor = join(root, 'fsmonitor.sh');
    try {
      await runGit(root, ['init', '--quiet']);
      await writeFile(join(root, 'source.ts'), 'needle\n');
      await runGit(root, ['add', '--', 'source.ts']);
      await writeFile(fsmonitor, `#!/bin/sh\nprintf x >> '${marker}'\nprintf 'token\\n'\n`);
      await chmod(fsmonitor, 0o700);
      await writeFile(join(root, '.gitconfig'), `[core]\n\tfsmonitor = ${fsmonitor}\n`);

      await runGit(root, ['status', '--short']);
      expect(existsSync(marker)).toBe(true);
      await rm(marker, { force: true });

      const result = await repoTools(root)
        .find((candidate) => candidate.name === 'grep')!
        .execute({ pattern: 'needle' });

      expect(result).toBe('source.ts:1: needle');
      expect(existsSync(marker)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

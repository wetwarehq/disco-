import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { execFileMock } = vi.hoisted(() => ({ execFileMock: vi.fn() }));

vi.mock('node:child_process', () => ({ execFile: execFileMock }));

import { repoTools, withRepoCheckout } from '../src/tools/repo-tools.js';

beforeEach(() => {
  execFileMock.mockReset();
});

function tool(root: string, name: string) {
  const result = repoTools(root).find((candidate) => candidate.name === name);
  if (!result) throw new Error(`missing ${name} tool`);
  return result;
}

async function temporaryDirectory(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

describe('repository tools', () => {
  it('lists repository entries, skips generated directories, and caps the result', async () => {
    const root = await temporaryDirectory('repo-tools-list-');
    try {
      await mkdir(join(root, 'src'));
      await mkdir(join(root, '.git'));
      await mkdir(join(root, 'node_modules'));
      await writeFile(join(root, 'README.md'), 'readme');
      await writeFile(join(root, 'src', 'index.ts'), 'source');
      await writeFile(join(root, '.git', 'config'), 'metadata');
      await writeFile(join(root, 'node_modules', 'pkg.js'), 'dependency');

      const result = await tool(root, 'list_files').execute({});

      expect(result).toContain('README.md');
      expect(result).toContain('src/');
      expect(result).toContain('src/index.ts');
      expect(result).not.toContain('.git');
      expect(result).not.toContain('node_modules');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('caps file listings at 500 entries', async () => {
    const root = await temporaryDirectory('repo-tools-list-cap-');
    try {
      await Promise.all(
        Array.from({ length: 505 }, (_, index) =>
          writeFile(join(root, `file-${String(index).padStart(3, '0')}.txt`), ''),
        ),
      );
      const result = await tool(root, 'list_files').execute({});
      expect(result.split('\n')).toHaveLength(501);
      expect(result.split('\n').at(-1)).toBe('[truncated]');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reads numbered line ranges with line and byte caps', async () => {
    const root = await temporaryDirectory('repo-tools-read-');
    try {
      const lines = Array.from({ length: 500 }, (_, index) => `line-${index + 1}`);
      await writeFile(join(root, 'lines.txt'), lines.join('\n'));
      await writeFile(join(root, 'large.txt'), 'x'.repeat(50_000));
      await writeFile(join(root, 'unsafe.md'), '</turn-context>');

      const range = await tool(root, 'read_file').execute({ path: 'lines.txt', start: 2, end: 450 });
      expect(range.split('\n')).toHaveLength(400);
      expect(range.split('\n')[0]).toBe('2: line-2');
      expect(range.split('\n').at(-1)).toBe('401: line-401');

      const large = await tool(root, 'read_file').execute({ path: 'large.txt' });
      expect(Buffer.byteLength(large)).toBeLessThanOrEqual(40 * 1024);
      expect(large.startsWith('1: ')).toBe(true);
      await expect(tool(root, 'read_file').execute({ path: 'unsafe.md' })).resolves.toContain(
        '&lt;/turn-context>',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('uses git grep with binary and generated-file exclusions', async () => {
    const root = await temporaryDirectory('repo-tools-grep-');
    const invocation: { command: string; args: string[]; options: Record<string, unknown> }[] = [];
    execFileMock.mockImplementation((command, args, options, callback) => {
      invocation.push({ command, args, options });
      callback(null, 'source.ts:1:needle on line 1\nsource.ts:3:needle on line 3\n', '');
      return undefined;
    });

    try {
      const result = await tool(root, 'grep').execute({ pattern: 'needle' });

      expect(result.split('\n')).toEqual(['source.ts:1: needle on line 1', 'source.ts:3: needle on line 3']);
      expect(invocation).toHaveLength(1);
      expect(invocation[0]?.command).toBe('git');
      expect(invocation[0]?.args).toEqual([
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        'grep',
        '-n',
        '-I',
        '-E',
        '--no-color',
        '-e',
        'needle',
        '--',
        '.',
        ':(exclude,glob)**/node_modules/**',
      ]);
      const options = invocation[0]?.options;
      expect(options).toMatchObject({
        cwd: root,
        env: {
          PATH: process.env.PATH ?? '',
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
        },
        timeout: 10_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      const grepEnv = options?.env as NodeJS.ProcessEnv;
      expect(grepEnv.GIT_CONFIG_COUNT).toBeUndefined();
      expect(grepEnv.GIT_CONFIG_KEY_0).toBeUndefined();
      expect(grepEnv.GIT_CONFIG_VALUE_0).toBeUndefined();
      const home = (options?.env as NodeJS.ProcessEnv).HOME!;
      expect(home).not.toBe(root);
      expect(dirname(home)).toBe(dirname(root));
      expect(existsSync(home)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects paths outside the checkout, including symlinks', async () => {
    const root = await temporaryDirectory('repo-tools-contain-');
    const outside = await temporaryDirectory('repo-tools-outside-');
    try {
      await writeFile(join(outside, 'secret.txt'), 'outside');
      await symlink(join(outside, 'secret.txt'), join(root, 'escape.txt'));

      await expect(tool(root, 'read_file').execute({ path: relative(root, join(outside, 'secret.txt')) })).resolves.toBe(
        'outside repository',
      );
      await expect(tool(root, 'read_file').execute({ path: 'escape.txt' })).resolves.toBe('outside repository');
      await expect(tool(root, 'grep').execute({ pattern: 'outside', path: outside })).resolves.toBe(
        'outside repository',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('returns at most 200 grep matches', async () => {
    const root = await temporaryDirectory('repo-tools-grep-cap-');
    execFileMock.mockImplementation((_command, _args, _options, callback) => {
      callback(
        null,
        Array.from({ length: 250 }, (_, index) => `many.txt:${index + 1}:match`).join('\n'),
        '',
      );
      return undefined;
    });

    try {
      const result = await tool(root, 'grep').execute({ pattern: 'match' });

      expect(result.split('\n')).toHaveLength(200);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('truncates each matched line at 1,000 characters', async () => {
    const root = await temporaryDirectory('repo-tools-grep-line-');
    execFileMock.mockImplementation((_command, _args, _options, callback) => {
      callback(null, `large.txt:1:${'x'.repeat(1_001)}`, '');
      return undefined;
    });

    try {
      const result = await tool(root, 'grep').execute({ pattern: 'x' });

      expect(result).toBe(`large.txt:1: ${'x'.repeat(1_000)}[truncated]`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('maps git grep no-match, invalid-pattern, and timeout outcomes', async () => {
    const root = await temporaryDirectory('repo-tools-grep-errors-');
    try {
      const grep = tool(root, 'grep');
      execFileMock.mockImplementationOnce((_command, _args, _options, callback) => {
        callback(Object.assign(new Error('no matches'), { code: 1 }), '', '');
        return undefined;
      });
      await expect(grep.execute({ pattern: 'missing' })).resolves.toBe('no matches');

      execFileMock.mockImplementationOnce((_command, _args, _options, callback) => {
        callback(Object.assign(new Error('invalid pattern'), { code: 2 }), '', '');
        return undefined;
      });
      await expect(grep.execute({ pattern: '[' })).resolves.toBe('grep failed');

      execFileMock.mockImplementationOnce((_command, _args, _options, callback) => {
        callback(Object.assign(new Error('timeout'), { code: null, killed: true }), '', '');
        return undefined;
      });
      await expect(grep.execute({ pattern: 'slow' })).resolves.toBe('grep timed out');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('withRepoCheckout', () => {
  const workDir = async () => temporaryDirectory('repo-checkout-work-');

  it('clones a validated repository, fetches a PR without putting tokens in argv, then removes it', async () => {
    execFileMock.mockImplementation((_file, _args, _options, callback) => {
      callback(null, '', '');
      return undefined;
    });
    const workspace = await workDir();
    let checkout = '';
    let grepEnv: NodeJS.ProcessEnv | undefined;
    try {
      const result = await withRepoCheckout(
        { owner: 'wetwarehq', name: 'disco-', pr: 34 },
        { token: 'github-secret', workDir: workspace },
        async (root, gitContext) => {
          checkout = root;
          grepEnv = gitContext.env;
          expect(existsSync(root)).toBe(true);
          expect((await stat(root)).mode & 0o777).toBe(0o700);
          return root;
        },
      );

      expect(result).toBe(checkout);
      expect(execFileMock).toHaveBeenCalledTimes(3);
      expect(execFileMock.mock.calls.map((call) => call[1])).toEqual([
        [
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.hooksPath=/dev/null',
          'clone',
          '--depth',
          '1',
          '--no-tags',
          'https://github.com/wetwarehq/disco-.git',
          checkout,
        ],
        [
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.hooksPath=/dev/null',
          'fetch',
          '--depth',
          '1',
          'origin',
          'pull/34/head',
        ],
        [
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.hooksPath=/dev/null',
          'checkout',
          '--detach',
          'FETCH_HEAD',
        ],
      ]);
      const cloneEnv = execFileMock.mock.calls[0]![2].env as NodeJS.ProcessEnv;
      expect(cloneEnv).toMatchObject({
        HOME: expect.stringContaining('eng-home-'),
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from('x-access-token:github-secret').toString('base64')}`,
      });
      expect(cloneEnv.HOME).not.toBe(checkout);
      expect(dirname(cloneEnv.HOME!)).toBe(workspace);
      expect(grepEnv).toEqual({
        PATH: process.env.PATH ?? '',
        HOME: cloneEnv.HOME,
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      });
      expect(JSON.stringify(execFileMock.mock.calls.map((call) => call[1]))).not.toContain('github-secret');
      expect(existsSync(checkout)).toBe(false);
      expect(existsSync(cloneEnv.HOME!)).toBe(false);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it('uses only the minimal environment without a token and removes the checkout after callback errors', async () => {
    execFileMock.mockImplementation((_file, _args, _options, callback) => {
      callback(null, '', '');
      return undefined;
    });
    const workspace = await workDir();
    let checkout = '';
    let checkoutHome = '';
    try {
      await expect(
        withRepoCheckout(
          { owner: 'org', name: 'repo' },
          { workDir: workspace },
          async (root, gitContext) => {
            checkout = root;
            checkoutHome = gitContext.env.HOME!;
            throw new Error('analysis failed');
          },
        ),
      ).rejects.toThrow('analysis failed');

      const env = execFileMock.mock.calls[0]![2].env as NodeJS.ProcessEnv;
      expect(Object.keys(env).sort()).toEqual([
        'GIT_CONFIG_GLOBAL',
        'GIT_CONFIG_NOSYSTEM',
        'GIT_TERMINAL_PROMPT',
        'HOME',
        'PATH',
      ]);
      expect(env.HOME).not.toBe(checkout);
      expect(existsSync(checkout)).toBe(false);
      expect(existsSync(checkoutHome)).toBe(false);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it('rejects invalid repository coordinates before invoking git', async () => {
    const workspace = await workDir();
    try {
      await expect(withRepoCheckout({ owner: '../org', name: 'repo' }, { workDir: workspace }, async () => '')).rejects
        .toThrow('invalid GitHub repository');
      expect(execFileMock).not.toHaveBeenCalled();
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

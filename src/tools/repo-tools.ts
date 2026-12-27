import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { untrusted, type LoopTool } from '../agent/loop.js';

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_LIST_ENTRIES = 500;
const MAX_READ_LINES = 400;
const MAX_READ_BYTES = 40 * 1024;
const MAX_GREP_MATCHES = 200;
const GREP_TIMEOUT_MS = 10_000;
const MAX_GREP_BUFFER_BYTES = 2 * 1024 * 1024;
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules']);

interface RepoPathEntry {
  path: string;
  directory: boolean;
}

export interface RepoGitContext {
  env: NodeJS.ProcessEnv;
}

export interface RepoToolsOptions {
  grepMaxBufferBytes?: number;
}

function createGitContext(home: string): RepoGitContext {
  return {
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  };
}

function gitEnvironment(context: RepoGitContext, token?: string): NodeJS.ProcessEnv {
  const env = { ...context.env };
  if (token) {
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  }
  return env;
}

function gitArgs(args: string[]): string[] {
  return ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args];
}

function validRepoName(value: string): boolean {
  return /^[A-Za-z0-9_.-]+$/.test(value) && value !== '.' && value !== '..';
}

function relativePath(root: string, path: string): string {
  return relative(root, path).split(sep).join('/');
}

function outsideRepository(root: string, path: string): boolean {
  return path !== root && !path.startsWith(`${root}${sep}`);
}

async function containedPath(root: string, path: string): Promise<{ root: string; path: string }> {
  const realRoot = await realpath(root);
  let realPath: string;
  try {
    realPath = await realpath(resolve(realRoot, path || '.'));
  } catch {
    throw new Error('path unavailable');
  }
  if (outsideRepository(realRoot, realPath)) throw new Error('outside repository');
  return { root: realRoot, path: realPath };
}

async function* walkTree(directory: string): AsyncGenerator<RepoPathEntry> {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (SKIPPED_DIRECTORIES.has(entry.name) || entry.isSymbolicLink()) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      yield { path, directory: true };
      yield* walkTree(path);
    } else if (entry.isFile()) {
      yield { path, directory: false };
    }
  }
}

function isSkippedPath(root: string, path: string): boolean {
  return relativePath(root, path).split('/').some((part) => SKIPPED_DIRECTORIES.has(part));
}

function toolError(error: unknown, fallback: string): string {
  return error instanceof Error && ['outside repository', 'grep timed out'].includes(error.message)
    ? error.message
    : fallback;
}

function numberedLines(lines: string[], start: number, end: number): string {
  let output = '';
  for (let index = start - 1; index < lines.length && index < end; index += 1) {
    const line = `${index + 1}: ${lines[index]}`;
    const separator = output ? '\n' : '';
    const remaining = MAX_READ_BYTES - Buffer.byteLength(output) - Buffer.byteLength(separator);
    if (remaining <= 0) break;
    if (Buffer.byteLength(line) > remaining) {
      output += separator + Buffer.from(line).subarray(0, remaining).toString('utf8').replace(/\uFFFD$/, '');
      break;
    }
    output += separator + line;
  }
  return output;
}

function validPathArgument(args: Record<string, unknown>): string | null {
  if (args.path === undefined) return '';
  return typeof args.path === 'string' && args.path.length <= 2_000 ? args.path : null;
}

function numberArgument(args: Record<string, unknown>, key: string): number | null {
  const value = args[key];
  if (value === undefined) return null;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : Number.NaN;
}

async function listFiles(root: string, path: string): Promise<string> {
  const target = await containedPath(root, path);
  if (isSkippedPath(target.root, target.path)) return 'path unavailable';
  const info = await stat(target.path);
  if (!info.isDirectory()) return 'not a directory';

  const files: string[] = [];
  for await (const entry of walkTree(target.path)) {
    files.push(`${relativePath(target.root, entry.path)}${entry.directory ? '/' : ''}`);
    if (files.length >= MAX_LIST_ENTRIES) return `${files.join('\n')}\n[truncated]`;
  }
  return files.join('\n') || '(empty directory)';
}

async function readRepositoryFile(
  root: string,
  path: string,
  start: number,
  end: number,
): Promise<string> {
  const target = await containedPath(root, path);
  if (isSkippedPath(target.root, target.path)) return 'path unavailable';
  const info = await stat(target.path);
  if (!info.isFile()) return 'not a file';
  const bytes = await readFile(target.path);
  if (bytes.subarray(0, 8_192).includes(0)) return 'binary file';
  return numberedLines(bytes.toString('utf8').split(/\r\n?|\n/), start, Math.min(end, start + MAX_READ_LINES - 1));
}

async function grepRepository(
  root: string,
  pattern: string,
  path: string,
  gitContext?: RepoGitContext,
  maxBufferBytes = MAX_GREP_BUFFER_BYTES,
): Promise<string> {
  const target = await containedPath(root, path);
  if (isSkippedPath(target.root, target.path)) return 'path unavailable';
  const info = await stat(target.path);
  if (!info.isFile() && !info.isDirectory()) return 'path unavailable';
  const searchPath = relativePath(target.root, target.path) || '.';
  const output = await withGitContext(target.root, gitContext, (context) =>
    new Promise<string>((resolvePromise, rejectPromise) => {
      execFile(
        'git',
        gitArgs([
          'grep',
          '-n',
          '-I',
          '-E',
          '--no-color',
          '-e',
          pattern,
          '--',
          searchPath,
          ':(exclude,glob)**/node_modules/**',
        ]),
        {
          cwd: target.root,
          env: context.env,
          timeout: GREP_TIMEOUT_MS,
          maxBuffer: maxBufferBytes,
        },
        (error, stdout) => {
          if (!error) {
            resolvePromise(stdout);
          } else if (error.code === 1) {
            resolvePromise('');
          } else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            const completeLines = stdout.split(/\r?\n/);
            completeLines.pop();
            resolvePromise(completeLines.join('\n'));
          } else if (
            error.code === 'ETIMEDOUT' ||
            (error.killed && (error.code === null || error.code === undefined))
          ) {
            rejectPromise(new Error('grep timed out'));
          } else {
            rejectPromise(new Error('grep failed'));
          }
        },
      );
    }),
  );
  const matches = output
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(0, MAX_GREP_MATCHES)
    .flatMap((match) => {
      const parts = /^(.+?):(\d+):(.*)$/.exec(match);
      if (!parts) return [];
      const text = parts[3]!.length > 1_000 ? `${parts[3]!.slice(0, 1_000)}[truncated]` : parts[3]!;
      return [`${parts[1]}:${parts[2]}: ${text}`];
    });
  return matches.join('\n') || 'no matches';
}

async function withGitContext<T>(
  root: string,
  context: RepoGitContext | undefined,
  fn: (context: RepoGitContext) => Promise<T>,
): Promise<T> {
  if (context) return fn(context);
  const home = await mkdtemp(join(dirname(root), 'eng-home-'));
  try {
    return await fn(createGitContext(home));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

function runGit(
  args: string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile('git', gitArgs(args), options, (error) => {
      if (error) rejectPromise(error);
      else resolvePromise();
    });
  });
}

export async function withRepoCheckout<T>(
  repo: { owner: string; name: string; pr?: number },
  opts: { token?: string; workDir: string; timeoutMs?: number },
  fn: (root: string, gitContext: RepoGitContext) => Promise<T>,
): Promise<T> {
  if (!validRepoName(repo.owner) || !validRepoName(repo.name)) {
    throw new Error('invalid GitHub repository');
  }
  if (repo.pr !== undefined && (!Number.isSafeInteger(repo.pr) || repo.pr < 1)) {
    throw new Error('invalid pull request number');
  }
  await mkdir(opts.workDir, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(opts.workDir, 'eng-'));
  let home: string | undefined;
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    home = await mkdtemp(join(opts.workDir, 'eng-home-'));
    const gitContext = createGitContext(home);
    const env = gitEnvironment(gitContext, opts.token);
    await runGit(
      ['clone', '--depth', '1', '--no-tags', `https://github.com/${repo.owner}/${repo.name}.git`, root],
      { env, timeout, maxBuffer: 10 * 1024 * 1024 },
    );
    if (repo.pr !== undefined) {
      await runGit(['fetch', '--depth', '1', 'origin', `pull/${repo.pr}/head`], {
        cwd: root,
        env,
        timeout,
        maxBuffer: 10 * 1024 * 1024,
      });
      await runGit(['checkout', '--detach', 'FETCH_HEAD'], {
        cwd: root,
        env,
        timeout,
        maxBuffer: 10 * 1024 * 1024,
      });
    }
    return await fn(root, gitContext);
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      ...(home ? [rm(home, { recursive: true, force: true })] : []),
    ]);
  }
}

export function repoTools(
  root: string,
  gitContext?: RepoGitContext,
  options: RepoToolsOptions = {},
): LoopTool[] {
  return [
    {
      name: 'list_files',
      description: 'List repository files and directories below a path.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        additionalProperties: false,
      },
      async execute(args) {
        const path = validPathArgument(args);
        if (path === null) return 'invalid path';
        try {
          return untrusted(await listFiles(root, path), 40_000);
        } catch (error) {
          return toolError(error, 'list failed');
        }
      },
    },
    {
      name: 'read_file',
      description: 'Read a numbered range of up to 400 lines from a repository file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          start: { type: 'integer', minimum: 1 },
          end: { type: 'integer', minimum: 1 },
        },
        required: ['path'],
        additionalProperties: false,
      },
      async execute(args) {
        const path = validPathArgument(args);
        const start = numberArgument(args, 'start') ?? 1;
        const end = numberArgument(args, 'end') ?? start + MAX_READ_LINES - 1;
        if (
          args.path === undefined ||
          path === null ||
          Number.isNaN(start) ||
          Number.isNaN(end) ||
          end < start
        ) {
          return 'invalid range';
        }
        try {
          return untrusted(await readRepositoryFile(root, path, start, end), 40_000);
        } catch (error) {
          return toolError(error, 'read failed');
        }
      },
    },
    {
      name: 'grep',
      description: 'Search repository text files with a POSIX extended regular expression.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', minLength: 1, maxLength: 500 },
          path: { type: 'string' },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
      async execute(args) {
        const pattern = args.pattern;
        const path = validPathArgument(args);
        if (typeof pattern !== 'string' || pattern.length < 1 || pattern.length > 500) return 'invalid pattern';
        if (path === null) return 'invalid path';
        try {
          return untrusted(
            await grepRepository(
              root,
              pattern,
              path,
              gitContext,
              options.grepMaxBufferBytes ?? MAX_GREP_BUFFER_BYTES,
            ),
            40_000,
          );
        } catch (error) {
          return toolError(error, 'grep failed');
        }
      },
    },
  ];
}

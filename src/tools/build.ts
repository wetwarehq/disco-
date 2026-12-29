import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Prompt } from '../agent/prompt.js';
import type { HarnessName } from '../agent/harness.js';
import type { Effort } from '../router/effort.js';
import type { Envelope } from '../envelope.js';
import { isGitHubRepo, type FleetConfig, type Runtime } from '../fleet/config.js';
import type { ContextGate } from '../fleet/worker.js';
import { route } from '../router/rules.js';

export interface GitOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface BuildAgentOptions {
  harness: HarnessName;
  workdir: string;
  session: string;
  model: string;
  fallback?: string;
  effort: Effort;
}

export interface BuildRequest {
  repo: string;
  task: string;
  username: string;
  channelId: string;
  envelope: Envelope;
  model?: string;
  beforeCommit?: (
    tree: string,
    changedFiles: string[],
    readStaged: (path: string) => Promise<Buffer | null>,
  ) => Promise<string[] | void>;
  onAgentSummary?: (summary: string) => void;
  prBody?: () => string;
  onOpened?: (prUrl: string) => Promise<void>;
}

export type BuildStartResult =
  | { status: 'started' }
  | { status: 'busy' }
  | { status: 'unconfigured' }
  | { status: 'disallowed'; allowed: string[] };

export type BuildReservation = symbol;

export type BuildReservationResult =
  | { status: 'reserved'; reservation: BuildReservation }
  | Exclude<BuildStartResult, { status: 'started' }>;

export interface BuildDeps {
  runtime: Runtime;
  fleet: FleetConfig;
  gate: Pick<ContextGate, 'prompt'>;
  git: (args: string[], opts: GitOptions) => Promise<string>;
  gitBuffer?: (args: string[], opts: GitOptions) => Promise<Buffer>;
  fetchFn: typeof fetch;
  runAgent: (workPath: string, prompt: Prompt, options: BuildAgentOptions) => Promise<string>;
  notify: (channelId: string, content: string) => Promise<void>;
  log?: (message: string, extra: Record<string, unknown>) => void;
}

interface BuildJob extends BuildRequest {
  id: string;
  repo: string;
}

const MAX_CHANGED_FILES = 200;

function hostGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  if (process.env.HOME !== undefined) env.HOME = process.env.HOME;
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function buildHookPaths(tree: string, paths: string[]): string[] {
  const root = resolve(tree);
  return paths.map((path) => {
    if (typeof path !== 'string' || !path || path.includes('\0') || isAbsolute(path)) {
      throw new Error('beforeCommit returned a path outside the build tree');
    }
    const relativePath = relative(root, resolve(root, path));
    if (
      !relativePath ||
      relativePath === '..' ||
      relativePath.startsWith(`..${sep}`) ||
      isAbsolute(relativePath)
    ) {
      throw new Error('beforeCommit returned a path outside the build tree');
    }
    return relativePath.split(sep).join('/');
  });
}

function authenticatedGitEnv(token: string): NodeJS.ProcessEnv {
  return {
    ...hostGitEnv(),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  };
}

function runGitBufferOutput(args: string[], options: GitOptions = {}): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('git', args, {
      cwd: options.cwd,
      env: { ...hostGitEnv(), ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) resolvePromise(Buffer.concat(stdout));
      else reject(new Error(`git exited ${code ?? signal}: ${stderr.trim() || 'no output'}`));
    });
  });
}

export function runGit(args: string[], options: GitOptions = {}): Promise<string> {
  return runGitBufferOutput(args, options).then((output) => output.toString('utf8'));
}

export function runGitBuffer(args: string[], options: GitOptions = {}): Promise<Buffer> {
  return runGitBufferOutput(args, options);
}

function stagedPaths(output: string): { paths: string[]; deleted: Set<string> } {
  const fields = output.split('\0');
  const paths: string[] = [];
  const deleted = new Set<string>();
  for (let index = 0; index < fields.length; ) {
    const status = fields[index++]!;
    if (!status) continue;
    const count = /^[RC]/.test(status) ? 2 : 1;
    const changed = fields.slice(index, index + count).filter(Boolean);
    index += count;
    paths.push(...changed);
    if (status[0] === 'D' || status[0] === 'R') {
      if (changed[0]) deleted.add(changed[0]);
    }
  }
  return { paths, deleted };
}

function taskTitle(task: string): string {
  return task.split(/\r?\n/, 1)[0]?.trim().slice(0, 72) || 'Build requested from Discord';
}

function taskSlug(task: string): string {
  return task
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '') || 'build';
}

function cleanLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim().slice(0, 100);
}

function redact(message: string, token: string): string {
  let result = message;
  const values = [
    Buffer.from(`x-access-token:${token}`).toString('base64'),
    Buffer.from(token).toString('base64'),
    token,
  ];
  for (const value of values.sort((left, right) => right.length - left.length)) {
    if (value) result = result.split(value).join('***');
  }
  return result;
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

async function githubJson(
  fetchFn: typeof fetch,
  token: string,
  url: string,
  method = 'GET',
  body?: unknown,
): Promise<Record<string, unknown>> {
  const response = await fetchFn(url, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`GitHub API ${response.status}`);
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error('GitHub API returned invalid JSON');
  }
  const result = object(payload);
  if (!result) throw new Error('GitHub API returned invalid JSON');
  return result;
}

export class GitHubBuilds {
  private running = false;
  private reservation: BuildReservation | null = null;

  constructor(private deps: BuildDeps) {}

  allowedRepos(): string[] {
    return this.deps.fleet.integrations?.github?.repos ?? this.deps.fleet.defaults.specbases;
  }

  preflight(
    repo: string,
    reservation?: BuildReservation,
  ): Exclude<BuildStartResult, { status: 'started' }> | null {
    const allowed = this.allowedRepos();
    if (!isGitHubRepo(repo) || !allowed.includes(repo)) return { status: 'disallowed', allowed };
    if (!this.deps.runtime.githubToken || !this.deps.runtime.frontendSandboxImage) return { status: 'unconfigured' };
    if (this.running || (this.reservation && this.reservation !== reservation)) return { status: 'busy' };
    return null;
  }

  reserve(repo: string): BuildReservationResult {
    const preflight = this.preflight(repo);
    if (preflight) return preflight;
    const reservation = Symbol('github-build');
    this.reservation = reservation;
    return { status: 'reserved', reservation };
  }

  releaseReservation(reservation: BuildReservation): void {
    if (this.reservation === reservation) this.reservation = null;
  }

  async start(
    request: BuildRequest,
    acknowledge: () => Promise<unknown>,
    reservation?: BuildReservation,
  ): Promise<BuildStartResult> {
    const preflight = this.preflight(request.repo, reservation);
    if (preflight) return preflight;
    if (reservation && this.reservation !== reservation) return { status: 'busy' };

    if (reservation) this.reservation = null;
    this.running = true;
    try {
      await acknowledge();
    } catch (error) {
      this.running = false;
      throw error;
    }

    const job: BuildJob = { ...request, repo: request.repo, id: randomUUID() };
    void this.execute(job).catch((error: unknown) => {
      this.log('github build failed', { error: this.redacted(error) });
      void this.post(job, 'Build failed.');
    });
    return { status: 'started' };
  }

  private repoGit(gitDir: string, tree: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
    return this.deps.git(
      [
        `--git-dir=${gitDir}`,
        `--work-tree=${tree}`,
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        ...args,
      ],
      { cwd: tree, env },
    );
  }

  private repoGitBuffer(gitDir: string, tree: string, args: string[], env: NodeJS.ProcessEnv): Promise<Buffer> {
    const gitArgs = [
      `--git-dir=${gitDir}`,
      `--work-tree=${tree}`,
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      ...args,
    ];
    const options = { cwd: tree, env };
    return this.deps.gitBuffer
      ? this.deps.gitBuffer(gitArgs, options)
      : this.deps.git(gitArgs, options).then((output) => Buffer.from(output, 'utf8'));
  }

  private log(message: string, extra: Record<string, unknown>): void {
    try {
      this.deps.log?.(message, extra);
    } catch {}
  }

  private redacted(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return redact(message, this.deps.runtime.githubToken ?? '');
  }

  private async post(job: BuildJob, content: string): Promise<void> {
    try {
      await this.deps.notify(job.channelId, content);
    } catch (error) {
      this.log('github build notification failed', { error: this.redacted(error) });
    }
  }

  private async execute(job: BuildJob): Promise<void> {
    const token = this.deps.runtime.githubToken!;
    const buildRoot = resolve(this.deps.runtime.dataDir, 'builds', job.id);
    const gitDir = join(buildRoot, 'git');
    const tree = join(buildRoot, 'tree');
    const session = `disco-build-${job.id}`;
    const sessionDir = resolve(this.deps.runtime.dataDir, 'sessions', session);
    try {
      mkdirSync(buildRoot, { recursive: true });
      const authEnv = authenticatedGitEnv(token);
      await this.deps.git(
        ['clone', '--depth', '1', '--separate-git-dir', gitDir, `https://github.com/${job.repo}.git`, tree],
        { cwd: buildRoot, env: authEnv },
      );

      const envelope: Envelope = {
        ...job.envelope,
        id: `disco-build:${job.id}`,
        text: job.task,
        attachments: [],
      };
      const routed = route(envelope, this.deps.fleet, true);
      if (!routed) throw new Error('unable to route build');
      const model = job.model ?? routed.bot.models?.engineering ?? this.deps.fleet.defaults.models?.engineering ?? routed.model;
      const fallback = this.deps.fleet.defaults.fallbacks?.engineering;
      const options: BuildAgentOptions = {
        harness: routed.harness,
        workdir: routed.workdir,
        session,
        model,
        fallback,
        effort: routed.effort,
      };
      const prompt = await this.deps.gate.prompt(
        envelope,
        { ...routed, specbases: [job.repo] },
        {
          turnContext: [
            `You are working in a fresh clone of ${job.repo}. Make the requested change and run the repository's checks if feasible. Do not commit, push, or touch .git. Your final message should summarize the change.`,
          ],
        },
      );
      const summary = await this.deps.runAgent(tree, prompt, options);
      job.onAgentSummary?.(summary);

      const env = hostGitEnv();
      await this.repoGit(gitDir, tree, ['add', '-A'], env);
      if (job.beforeCommit) {
        const staged = stagedPaths(
          await this.repoGit(gitDir, tree, ['diff', '--cached', '--name-status', '-z'], env),
        );
        const readStaged = async (path: string): Promise<Buffer | null> => {
          if (staged.deleted.has(path)) return null;
          return this.repoGitBuffer(gitDir, tree, ['show', `:${path}`], env);
        };
        if (staged.paths.length > 0) {
          const generated = await job.beforeCommit(tree, staged.paths, readStaged);
          const generatedPaths = buildHookPaths(tree, generated ?? []);
          if (generatedPaths.length > 0) {
            await this.repoGit(gitDir, tree, ['add', '-f', '--', ...generatedPaths], env);
          }
          await this.repoGit(gitDir, tree, ['add', '-A'], env);
        }
      }
      const staged = await this.repoGit(gitDir, tree, ['diff', '--cached', '--name-only'], env);
      const changedFiles = staged.split(/\r?\n/).filter((path) => path.length > 0);
      if (changedFiles.length === 0) {
        await this.post(job, `No changes for ${taskTitle(job.task)}.`);
        return;
      }
      if (changedFiles.length > MAX_CHANGED_FILES) {
        await this.post(job, 'Build changed too many files; not opened.');
        return;
      }

      const title = taskTitle(job.task);
      const username = cleanLine(job.username);
      const commitMessage = `${title}\n\nRequested in Discord by ${username}.`;
      await this.repoGit(
        gitDir,
        tree,
        ['-c', 'user.name=disco', '-c', 'user.email=disco@getwetware.xyz', 'commit', '-m', commitMessage],
        env,
      );

      const branch = `disco/${Math.floor(Date.now() / 1000)}-${taskSlug(job.task)}`;
      await this.repoGit(gitDir, tree, ['push', 'origin', `HEAD:refs/heads/${branch}`], authenticatedGitEnv(token));

      const repoUrl = `https://api.github.com/repos/${job.repo}`;
      const repository = await githubJson(this.deps.fetchFn, token, repoUrl);
      const base = typeof repository.default_branch === 'string' ? repository.default_branch : '';
      if (!base) throw new Error('GitHub repository has no default branch');
      const pr = await githubJson(this.deps.fetchFn, token, `${repoUrl}/pulls`, 'POST', {
        title,
        head: branch,
        base,
        body: [
          `${job.task}\n\n## Agent summary\n${summary.slice(0, 4000)}\n\nOpened by disco from Discord for ${username}.`,
          job.prBody?.(),
        ]
          .filter(Boolean)
          .join('\n\n'),
      });
      const url = typeof pr.html_url === 'string' ? pr.html_url : '';
      if (!url) throw new Error('GitHub API returned no pull request URL');
      try {
        await job.onOpened?.(url);
      } catch (error) {
        this.log('github build post-open hook failed', { error: this.redacted(error) });
      }
      await this.post(job, `Opened ${url} for ${username}: ${title}`);
    } catch (error) {
      this.log('github build failed', { error: this.redacted(error) });
      await this.post(job, 'Build failed.');
    } finally {
      for (const path of [buildRoot, sessionDir]) {
        try {
          rmSync(path, { recursive: true, force: true });
        } catch (error) {
          this.log('github build cleanup failed', { error: this.redacted(error) });
        }
      }
      this.running = false;
    }
  }
}

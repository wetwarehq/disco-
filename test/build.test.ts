import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Prompt } from '../src/agent/prompt.js';
import type { Envelope } from '../src/envelope.js';
import { parseFleet, type Runtime } from '../src/fleet/config.js';
import {
  GitHubBuilds,
  type BuildAgentOptions,
  type BuildDeps,
  type BuildRequest,
  type GitOptions,
} from '../src/tools/build.js';

const dirs: string[] = [];
const token = 'test-github-token';

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'disco-build-'));
  dirs.push(dir);
  return dir;
}

function fleet() {
  return parseFleet({
    bots: [
      {
        name: 'disco',
        tokenEnv: 'DISCORD_TOKEN',
        role: 'builder',
        models: { engineering: 'bot-engineering-model' },
        channels: [{ channelId: 'channel-1', always: true }],
      },
    ],
    defaults: {
      specbases: ['wetwareorg/helix'],
      models: { engineering: 'fleet-engineering-model' },
      fallbacks: { engineering: 'engineering-fallback' },
    },
  });
}

function runtime(dataDir = tempDir(), over: Partial<Runtime> = {}): Runtime {
  return {
    dataDir,
    waterPath: '/opt/disco/vendor/water',
    githubToken: token,
    frontendSandboxImage: 'disco-pi',
    appsUrl: 'https://apps.example',
    keystoreFile: join(dataDir, 'keystore.sealed'),
    setupCodeFile: join(dataDir, 'setup-code'),
    secretsFile: join(dataDir, 'secrets.env'),
    httpPort: 8787,
    httpHost: '127.0.0.1',
    piBin: 'pi',
    agyBin: 'agy',
    agyBaseUrl: 'https://openrouter.ai/api',
    sttModel: 'stt',
    ttsModel: 'tts',
    ttsVoice: 'Jessica',
    ttsUrlVoice: 'conversational_a',
    ...over,
    rubricsIssue: over.rubricsIssue ?? 'WET-198',
  };
}

function envelope(task: string): Envelope {
  return {
    id: 'discord-build',
    bot: 'disco',
    guildId: 'guild-1',
    channelId: 'channel-1',
    parentChannelId: 'channel-1',
    threadId: null,
    userId: 'user-1',
    userName: 'alice',
    text: task,
    attachments: [],
    hops: 0,
  };
}

function request(over: Partial<BuildRequest> = {}): BuildRequest {
  const task = over.task ?? 'Add health endpoint\nMore details';
  return {
    repo: 'wetwareorg/helix',
    task,
    username: 'alice',
    channelId: 'channel-1',
    envelope: envelope(task),
    ...over,
  };
}

function deps(over: Partial<BuildDeps> = {}): BuildDeps {
  const dataDir = tempDir();
  return {
    runtime: runtime(dataDir),
    fleet: fleet(),
    gate: { prompt: vi.fn(async () => ({ system: 'system', user: 'user' })) },
    git: vi.fn(async () => ''),
    fetchFn: (async () => Response.json({ default_branch: 'main' })) as typeof fetch,
    runAgent: vi.fn(async () => 'Agent summary'),
    notify: vi.fn(async () => {}),
    log: vi.fn(),
    ...over,
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('GitHubBuilds', () => {
  it('rejects repositories outside the allowlist before cloning', async () => {
    const d = deps();
    const runner = new GitHubBuilds(d);
    const acknowledge = vi.fn(async () => {});

    await expect(runner.start(request({ repo: 'wetwareorg/other' }), acknowledge)).resolves.toEqual({
      status: 'disallowed',
      allowed: ['wetwareorg/helix'],
    });
    expect(d.git).not.toHaveBeenCalled();
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it('reserves the build lock during research and transfers it to the build', async () => {
    let agentStarted!: () => void;
    let resumeAgent!: () => void;
    const started = new Promise<void>((resolve) => {
      agentStarted = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      resumeAgent = resolve;
    });
    const runAgent = vi.fn(async () => {
      agentStarted();
      await blocked;
      return 'done';
    });
    const d = deps({ runAgent });
    const runner = new GitHubBuilds(d);
    const result = runner.reserve('wetwareorg/helix');
    expect(result.status).toBe('reserved');
    if (result.status !== 'reserved') return;

    const competingAck = vi.fn(async () => {});
    await expect(runner.start(request({ task: 'Competing build' }), competingAck)).resolves.toEqual({
      status: 'busy',
    });
    expect(competingAck).not.toHaveBeenCalled();
    await expect(runner.start(request(), vi.fn(async () => {}), result.reservation)).resolves.toEqual({
      status: 'started',
    });
    await started;
    expect(runner.preflight('wetwareorg/helix')).toEqual({ status: 'busy' });

    resumeAgent();
    await vi.waitFor(() => expect(d.notify).toHaveBeenCalledWith('channel-1', 'No changes for Add health endpoint.'));
    await vi.waitFor(() => expect(runner.preflight('wetwareorg/helix')).toBeNull());
  });

  it.each([
    ['without token', { githubToken: undefined }],
    ['without sandbox image', { frontendSandboxImage: undefined }],
  ])('rejects an unconfigured build %s without cloning', async (_label, config) => {
    const d = deps({ runtime: runtime(tempDir(), config) });
    const runner = new GitHubBuilds(d);

    await expect(runner.start(request(), vi.fn(async () => {}))).resolves.toEqual({ status: 'unconfigured' });
    expect(d.git).not.toHaveBeenCalled();
  });

  it('skips pre-commit hooks and does not open a PR when the agent has no changes', async () => {
    const git = vi.fn(async (_args: string[], _opts: GitOptions) => '');
    const fetchCalls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({ url: String(url), init });
      return Response.json({ default_branch: 'main' });
    }) as typeof fetch;
    const d = deps({ git, fetchFn });
    const runner = new GitHubBuilds(d);
    const beforeCommit = vi.fn(async () => ['skills/recurse.md']);

    await expect(
      runner.start(request({ beforeCommit }), vi.fn(async () => {})),
    ).resolves.toEqual({ status: 'started' });
    await vi.waitFor(() => expect(d.notify).toHaveBeenCalledWith('channel-1', 'No changes for Add health endpoint.'));
    expect(beforeCommit).not.toHaveBeenCalled();
    expect(git.mock.calls.some(([args]) => args.includes('push'))).toBe(false);
    expect(fetchCalls).toHaveLength(0);
  });

  it('does not push when the agent stages over 200 files', async () => {
    const git = vi.fn(async (args: string[]) =>
      args.includes('diff') ? Array.from({ length: 201 }, (_, index) => `src/${index}.ts`).join('\n') : '',
    );
    const fetchFn = vi.fn(async () => Response.json({ default_branch: 'main' })) as typeof fetch;
    const d = deps({ git, fetchFn });
    const runner = new GitHubBuilds(d);

    await runner.start(request(), vi.fn(async () => {}));
    await vi.waitFor(() =>
      expect(d.notify).toHaveBeenCalledWith('channel-1', 'Build changed too many files; not opened.'),
    );
    expect(git.mock.calls.some(([args]) => args.includes('push'))).toBe(false);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('runs pre-commit hooks on staged files, recounts their files, and invokes the opened hook', async () => {
    const gitCalls: string[][] = [];
    const git = vi.fn(async (args: string[]) => {
      gitCalls.push(args);
      if (args.includes('--name-status')) return 'M\0src/model.ts\0';
      if (args.includes('--name-only')) {
        return 'src/model.ts\nskills/recurse.md\nledger/recurse/0001-skills.git1.txt\n';
      }
      return '';
    });
    const gitBuffer = vi.fn(async (args: string[]) => {
      gitCalls.push(args);
      return Buffer.from('staged model bytes');
    });
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      init?.method === 'POST'
        ? Response.json({ html_url: 'https://github.com/wetwareorg/helix/pull/8' })
        : Response.json({ default_branch: 'main' })) as typeof fetch;
    const beforeCommit = vi.fn(
      async (
        _tree: string,
        changedFiles: string[],
        readStaged: (path: string) => Promise<Buffer | null>,
      ) => {
        expect(changedFiles).toEqual(['src/model.ts']);
        expect(await readStaged('src/model.ts')).toEqual(Buffer.from('staged model bytes'));
        return ['skills/recurse.md', 'ledger/recurse/0001-skills.git1.txt'];
      },
    );
    const onOpened = vi.fn(async (_prUrl: string) => {});
    const onAgentSummary = vi.fn();
    const d = deps({ git, gitBuffer, fetchFn });
    const runner = new GitHubBuilds(d);

    await runner.start(
      request({
        beforeCommit,
        onAgentSummary,
        prBody: () => 'Ledger: ledger/recurse/0001-skills.git1.txt (root abc).',
        onOpened,
      }),
      vi.fn(async () => {}),
    );
    await vi.waitFor(() =>
      expect(d.notify).toHaveBeenCalledWith(
        'channel-1',
        'Opened https://github.com/wetwareorg/helix/pull/8 for alice: Add health endpoint',
      ),
    );

    expect(beforeCommit).toHaveBeenCalledOnce();
    expect(onAgentSummary).toHaveBeenCalledWith('Agent summary');
    expect(gitBuffer.mock.calls[0]?.[0]).toEqual(expect.arrayContaining(['show', ':src/model.ts']));
    const statusIndex = gitCalls.findIndex((args) => args.includes('--name-status'));
    const showIndex = gitCalls.findIndex((args) => args.includes('show'));
    const adds = gitCalls.flatMap((args, index) => (args.includes('add') ? [index] : []));
    expect(adds).toHaveLength(3);
    expect(adds[0]).toBeLessThan(statusIndex);
    expect(statusIndex).toBeLessThan(showIndex);
    expect(showIndex).toBeLessThan(adds[1]!);
    expect(gitCalls[adds[1]!]!).toEqual(
      expect.arrayContaining([
        'add',
        '-f',
        '--',
        'skills/recurse.md',
        'ledger/recurse/0001-skills.git1.txt',
      ]),
    );
    expect(adds[1]).toBeLessThan(adds[2]!);
    expect(onOpened).toHaveBeenCalledWith('https://github.com/wetwareorg/helix/pull/8');
    const postBody = JSON.parse(String(vi.mocked(fetchFn).mock.calls[1]?.[1]?.body)) as { body: string };
    expect(postBody.body).toContain('Ledger: ledger/recurse/0001-skills.git1.txt (root abc).');
  });

  it('counts generated files against the changed-file limit', async () => {
    const generated = Array.from({ length: 201 }, (_, index) => `generated/${index}.txt`);
    const git = vi.fn(async (args: string[]) => {
      if (args.includes('--name-status')) return generated.map((path) => `A\0${path}\0`).join('');
      if (args.includes('--name-only')) return generated.join('\n');
      return '';
    });
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      init?.method === 'POST'
        ? Response.json({ html_url: 'https://github.com/wetwareorg/helix/pull/8' })
        : Response.json({ default_branch: 'main' })) as typeof fetch;
    const d = deps({ git, fetchFn });
    const runner = new GitHubBuilds(d);
    await runner.start(request({ beforeCommit: async () => generated }), vi.fn(async () => {}));
    await vi.waitFor(() =>
      expect(d.notify).toHaveBeenCalledWith('channel-1', 'Build changed too many files; not opened.'),
    );
    expect(git.mock.calls.some(([args]) => args.includes('push'))).toBe(false);
    expect(fetchFn).not.toHaveBeenCalledWith(expect.stringContaining('/pulls'), expect.anything());
  });

  it('force-stages hook artifacts ignored by repository gitignore rules', async () => {
    const generated = [
      'ledger/recurse/0001-spec.md',
      'ledger/recurse/0001-record.git1.txt',
      'ledger/recurse/0001-record.git1.sig',
      'ledger/recurse/keys/fingerprint.pem',
    ];
    let staged = '';
    const git = vi.fn(async (args: string[], opts: GitOptions) => {
      if (args[0] === 'clone') {
        const gitDir = args[args.indexOf('--separate-git-dir') + 1]!;
        const tree = args.at(-1)!;
        execFileSync('git', ['init', '--separate-git-dir', gitDir, tree], { stdio: 'ignore' });
        return '';
      }
      if (args.includes('add') || args.includes('diff')) {
        const output = execFileSync('git', args, {
          cwd: opts.cwd,
          env: opts.env,
          encoding: 'utf8',
        });
        if (args.includes('--name-only')) staged = output;
        return output;
      }
      return '';
    });
    const runAgent = vi.fn(async (tree: string) => {
      writeFileSync(join(tree, '.gitignore'), '*.pem\nledger/\n');
      writeFileSync(join(tree, 'README.md'), 'updated');
      return 'Agent summary';
    });
    const beforeCommit = vi.fn(async (tree: string) => {
      for (const path of generated) {
        const absolute = join(tree, path);
        mkdirSync(dirname(absolute), { recursive: true });
        writeFileSync(absolute, path);
      }
      return generated;
    });
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      init?.method === 'POST'
        ? Response.json({ html_url: 'https://github.com/wetwareorg/helix/pull/9' })
        : Response.json({ default_branch: 'main' })) as typeof fetch;
    const d = deps({ git, fetchFn, runAgent });

    await new GitHubBuilds(d).start(request({ beforeCommit }), vi.fn(async () => {}));
    await vi.waitFor(() =>
      expect(d.notify).toHaveBeenCalledWith(
        'channel-1',
        'Opened https://github.com/wetwareorg/helix/pull/9 for alice: Add health endpoint',
      ),
    );

    expect(beforeCommit).toHaveBeenCalledOnce();
    expect(staged.split(/\r?\n/)).toEqual(expect.arrayContaining(['.gitignore', 'README.md', ...generated]));
  });

  it('rejects beforeCommit paths outside the build tree', async () => {
    const git = vi.fn(async (args: string[]) => (args.includes('--name-status') ? 'A\0README.md\0' : ''));
    const d = deps({ git });
    const runner = new GitHubBuilds(d);

    await runner.start(request({ beforeCommit: async () => ['../outside.txt'] }), vi.fn(async () => {}));
    await vi.waitFor(() => expect(d.notify).toHaveBeenCalledWith('channel-1', 'Build failed.'));

    expect(git.mock.calls.some(([args]) => args.includes('-f'))).toBe(false);
    expect(d.log).toHaveBeenCalledWith(
      'github build failed',
      expect.objectContaining({ error: 'beforeCommit returned a path outside the build tree' }),
    );
  });

  it('clones, runs the sandbox agent, commits, pushes and opens a pull request safely', async () => {
    const gitCalls: { args: string[]; opts: GitOptions }[] = [];
    const git = vi.fn(async (args: string[], opts: GitOptions) => {
      gitCalls.push({ args, opts });
      if (args.includes('diff')) return 'src/health.ts\n';
      return '';
    });
    const fetchCalls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({ url: String(url), init });
      if (init?.method === 'POST') return Response.json({ html_url: 'https://github.com/wetwareorg/helix/pull/7' });
      return Response.json({ default_branch: 'main' });
    }) as typeof fetch;
    const prompt: Prompt = { system: 'system', user: 'user' };
    const runAgent = vi.fn(async () => 'Agent summary');
    const gate = { prompt: vi.fn(async () => prompt) };
    const d = deps({ git, fetchFn, runAgent, gate });
    const runner = new GitHubBuilds(d);

    await runner.start(request(), vi.fn(async () => {}));
    await vi.waitFor(() =>
      expect(d.notify).toHaveBeenCalledWith(
        'channel-1',
        'Opened https://github.com/wetwareorg/helix/pull/7 for alice: Add health endpoint',
      ),
    );

    expect(gitCalls[0]!.args).toEqual([
      'clone',
      '--depth',
      '1',
      '--separate-git-dir',
      expect.stringContaining('/builds/'),
      'https://github.com/wetwareorg/helix.git',
      expect.stringContaining('/tree'),
    ]);
    const cloneEnv = gitCalls[0]!.opts.env!;
    expect(cloneEnv.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraheader');
    expect(cloneEnv.GITHUB_TOKEN).toBeUndefined();
    expect(JSON.stringify(cloneEnv)).not.toContain(token);
    expect(cloneEnv.GIT_CONFIG_VALUE_0).toBe(
      `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
    );

    const postCloneCalls = gitCalls.slice(1);
    expect(
      postCloneCalls.map(({ args }) => args.find((arg) => ['add', 'diff', 'commit', 'push'].includes(arg))),
    ).toEqual(['add', 'diff', 'commit', 'push']);
    for (const { args } of postCloneCalls) {
      expect(args.some((arg) => arg.startsWith('--git-dir='))).toBe(true);
      expect(args.some((arg) => arg.startsWith('--work-tree='))).toBe(true);
      expect(args).toContain('core.hooksPath=/dev/null');
      expect(args).toContain('core.fsmonitor=false');
      expect(args.join(' ')).not.toContain(token);
    }
    expect(gitCalls.find(({ args }) => args.includes('commit'))!.args).toContain('user.name=disco');
    expect(gitCalls.find(({ args }) => args.includes('commit'))!.args).toContain('user.email=disco@getwetware.xyz');
    const push = gitCalls.find(({ args }) => args.includes('push'))!;
    expect(push.args.at(-1)).toMatch(/^HEAD:refs\/heads\/disco\/\d+-add-health-endpoint-more-details$/);
    expect(push.opts.env?.GITHUB_TOKEN).toBeUndefined();
    expect(JSON.stringify(push.opts.env)).not.toContain(token);
    expect(push.opts.env?.GIT_CONFIG_VALUE_0).toBe(cloneEnv.GIT_CONFIG_VALUE_0);
    for (const { args, opts } of postCloneCalls.filter(({ args }) => !args.includes('push'))) {
      expect(JSON.stringify(opts.env)).not.toContain(token);
      expect(JSON.stringify(opts.env)).not.toContain(Buffer.from(token).toString('base64'));
      expect(JSON.stringify(opts.env)).not.toContain(Buffer.from(`x-access-token:${token}`).toString('base64'));
    }

    expect(gate.prompt).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Add health endpoint\nMore details' }),
      expect.objectContaining({ specbases: ['wetwareorg/helix'] }),
      { turnContext: [expect.stringContaining('fresh clone of wetwareorg/helix')] },
    );
    expect(runAgent).toHaveBeenCalledWith(
      expect.stringContaining('/tree'),
      prompt,
      expect.objectContaining({
        model: 'bot-engineering-model',
        fallback: 'engineering-fallback',
        session: expect.stringMatching(/^disco-build-/),
      }),
    );
    expect(fetchCalls.map(({ url }) => url)).toEqual([
      'https://api.github.com/repos/wetwareorg/helix',
      'https://api.github.com/repos/wetwareorg/helix/pulls',
    ]);
    expect(fetchCalls[0]!.init?.headers).toMatchObject({ authorization: `Bearer ${token}` });
    const prBody = JSON.parse(String(fetchCalls[1]!.init?.body)) as Record<string, string>;
    expect(prBody).toMatchObject({
      title: 'Add health endpoint',
      head: push.args.at(-1)!.replace('HEAD:refs/heads/', ''),
      base: 'main',
      body: 'Add health endpoint\nMore details\n\n## Agent summary\nAgent summary\n\nOpened by disco from Discord for alice.',
    });
    expect(gitCalls.every(({ opts }) => opts.env?.GIT_TERMINAL_PROMPT === '0')).toBe(true);
    expect(gitCalls.every(({ opts }) => opts.env?.GIT_CONFIG_NOSYSTEM === '1')).toBe(true);
    expect(gitCalls.every(({ args }) => !args.join(' ').includes(Buffer.from(token).toString('base64')))).toBe(true);
  });

  it('cleans the clone and build session after an agent failure', async () => {
    let workPath = '';
    let session = '';
    const runAgent = vi.fn(async (path: string, _prompt: Prompt, options: BuildAgentOptions) => {
      workPath = path;
      session = options.session;
      throw new Error(
        `agent failed ${token} ${Buffer.from(token).toString('base64')} ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
      );
    });
    const d = deps({ runAgent });
    const runner = new GitHubBuilds(d);

    await runner.start(request(), vi.fn(async () => {}));
    await vi.waitFor(() => expect(d.notify).toHaveBeenCalledWith('channel-1', 'Build failed.'));
    await vi.waitFor(() => {
      expect(existsSync(dirname(workPath))).toBe(false);
      expect(existsSync(join(d.runtime.dataDir, 'sessions', session))).toBe(false);
    });
    const logged = JSON.stringify(vi.mocked(d.log!).mock.calls);
    expect(logged).toContain('agent failed *** *** ***');
    expect(logged).not.toContain(token);
    expect(logged).not.toContain(Buffer.from(token).toString('base64'));
    expect(logged).not.toContain(Buffer.from(`x-access-token:${token}`).toString('base64'));
  });

  it('rejects a second build while the first build is active', async () => {
    let agentStarted!: () => void;
    let resumeAgent!: () => void;
    const started = new Promise<void>((resolve) => {
      agentStarted = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      resumeAgent = resolve;
    });
    const runAgent = vi.fn(async () => {
      agentStarted();
      await blocked;
      return 'done';
    });
    const d = deps({ runAgent });
    const runner = new GitHubBuilds(d);
    const ack = vi.fn(async () => {});

    await expect(runner.start(request(), ack)).resolves.toEqual({ status: 'started' });
    await started;
    const secondAck = vi.fn(async () => {});
    await expect(runner.start(request({ task: 'Another change' }), secondAck)).resolves.toEqual({ status: 'busy' });
    expect(secondAck).not.toHaveBeenCalled();

    resumeAgent();
    await vi.waitFor(() => expect(d.notify).toHaveBeenCalledWith('channel-1', 'No changes for Add health endpoint.'));
  });
});

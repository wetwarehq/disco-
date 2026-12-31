import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agyCommand, agyModel, parseAgy } from '../src/agent/agy.js';
import { ensureTerminalBox, piCommand, removeThreadBoxes, terminalBoxName, tmuxLabel } from '../src/agent/pi.js';
import {
  cleanEphemeralDirs,
  HARNESSES,
  runHarness,
  stopThreadTerminals,
  type HarnessName,
} from '../src/agent/harness.js';
import { spawnCommand, type AgentRun } from '../src/agent/run.js';
import { parseFleet, type Runtime } from '../src/fleet/config.js';
import { route } from '../src/router/rules.js';

const dataDir = mkdtempSync(join(tmpdir(), 'disco-agy-'));
const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const runtime = (over: Partial<Runtime> = {}): Runtime => ({
  dataDir,
  waterPath: '/opt/disco/vendor/water',
  setupCodeFile: join(dataDir, 'setup-code'),
  secretsFile: join(dataDir, 'secrets.env'),
  keystoreFile: join(dataDir, 'keystore.sealed'),
  appsUrl: 'https://apps.getwetware.xyz',
  piBin: 'pi',
  agyBin: '/home/ubuntu/.local/bin/agy',
  agyBaseUrl: 'https://openrouter.ai/api',
  httpPort: 8787,
  httpHost: '127.0.0.1',
  sttModel: 'stt',
  ttsModel: 'tts',
  ttsVoice: 'Jessica',
  ttsUrlVoice: 'conversational_a',
  openrouterApiKey: 'openrouter-key',
  ...over,
  rubricsIssue: over.rubricsIssue ?? 'WET-198',
});
const run = (over: Partial<AgentRun> = {}): AgentRun => ({
  workdir: 'work',
  session: 'session',
  model: 'openrouter/prime-intellect/intellect-4',
  prompt: { system: 'SYSTEM INSTRUCTIONS', user: 'USER MESSAGE' },
  ...over,
});

type DockerResult = { stdout: string; stderr: string };
type DockerExec = NonNullable<Parameters<typeof ensureTerminalBox>[4]>;
type DockerExecOptions = Parameters<DockerExec>[2];

function dockerExecFake(handler: (args: string[], options: DockerExecOptions) => Promise<DockerResult>): DockerExec {
  return (async (file, args, options) => {
    if (file !== 'docker') throw new Error(`unexpected executable: ${file}`);
    return handler(args, options);
  }) as DockerExec;
}

function expectedCreateArgs(image: string, name: string, work: string, session: string): string[] {
  return [
    'run',
    '-d',
    '--name',
    name,
    '--label',
    'disco.terminal=1',
    '--init',
    '--memory',
    '2g',
    '--cpus',
    '1.5',
    '--pids-limit',
    '512',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--user',
    `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
    '-e',
    'HOME=/tmp',
    '-v',
    `${work}:/workspace`,
    '-v',
    `${session}:/session`,
    '-w',
    '/workspace',
    '--entrypoint',
    'sleep',
    image,
    'infinity',
  ];
}

describe('piCommand', () => {
  it('adds the tmux extension and session label only for terminal runs on host and Docker', () => {
    const hostRun = run({ session: 'terminal-host', terminal: true });
    const hostSession = join(dataDir, 'sessions', hostRun.session);
    const hostLabel = tmuxLabel(hostSession);
    const hostCommand = piCommand(runtime({ sshxServer: 'https://sshx.test' }), hostRun);
    expect(hostCommand.args).toContain('-e');
    expect(hostCommand.args).toContain(`${hostSession}/tmux.js`);
    expect(hostCommand.env.DISCO_TMUX_LABEL).toBe(hostLabel);
    expect(hostCommand.env.DISCO_SESSION_DIR).toBe(hostSession);
    expect(hostCommand.env.DISCO_SSHX_SERVER).toBe('https://sshx.test');
    expect(readFileSync(`${hostSession}/tmux.js`, 'utf8')).toBe(
      readFileSync(new URL('../src/agent/tmux-extension.js', import.meta.url), 'utf8'),
    );

    const dockerRun = run({ session: 'terminal-docker', terminal: true });
    const dockerSession = join(dataDir, 'sessions', dockerRun.session);
    const dockerLabel = tmuxLabel(dockerSession);
    const dockerCommand = piCommand(
      runtime({ sandboxImage: 'disco-pi', sshxServer: 'https://sshx.test' }),
      dockerRun,
    );
    const extensionIndex = dockerCommand.args.indexOf('-e', dockerCommand.args.indexOf('--append-system-prompt') + 2);
    expect(dockerCommand.args[extensionIndex + 1]).toBe('/session/tmux.js');
    expect(dockerCommand.args).toContain('DISCO_TMUX_LABEL');
    expect(dockerCommand.env.DISCO_TMUX_LABEL).toBe(dockerLabel);
    expect(dockerCommand.env.DISCO_SESSION_DIR).toBe('/session');
    expect(dockerCommand.env.DISCO_SSHX_SERVER).toBe('https://sshx.test');
    expect(dockerCommand.args).toContain('DISCO_SESSION_DIR=/session');
    expect(dockerCommand.args).toContain('DISCO_SSHX_SERVER');

    const regularHost = piCommand(runtime(), run({ session: 'regular-host' }));
    expect(regularHost.args).not.toContain('-e');
    expect(regularHost.env).not.toHaveProperty('DISCO_TMUX_LABEL');
    expect(regularHost.env).not.toHaveProperty('DISCO_SESSION_DIR');
    const regularDocker = piCommand(runtime({ sandboxImage: 'disco-pi' }), run({ session: 'regular-docker' }));
    expect(regularDocker.args).not.toContain('DISCO_TMUX_LABEL');
    expect(regularDocker.env).not.toHaveProperty('DISCO_TMUX_LABEL');
    expect(regularDocker.env).not.toHaveProperty('DISCO_SESSION_DIR');
  });

  it('passes TMUX_TMPDIR through to host Pi only when configured', () => {
    const previous = process.env.TMUX_TMPDIR;
    process.env.TMUX_TMPDIR = '/tmp/disco-tmux-test';
    try {
      expect(piCommand(runtime(), run()).env.TMUX_TMPDIR).toBe('/tmp/disco-tmux-test');
      expect(
        piCommand(runtime({ sandboxImage: 'disco-pi' }), run({ terminal: true })).env,
      ).not.toHaveProperty('TMUX_TMPDIR');
    } finally {
      if (previous === undefined) delete process.env.TMUX_TMPDIR;
      else process.env.TMUX_TMPDIR = previous;
    }
  });

  it('passes Docker endpoint settings to the host Docker CLI, not into containers', () => {
    const previous = process.env.DOCKER_HOST;
    process.env.DOCKER_HOST = 'tcp://docker.test:2376';
    try {
      const persistent = piCommand(runtime({ sandboxImage: 'disco-pi' }), run({ terminal: true }));
      const temporary = piCommand(
        runtime({ sandboxImage: 'disco-pi' }),
        run({ terminal: true, ephemeral: true }),
      );

      expect(persistent.env.DOCKER_HOST).toBe('tcp://docker.test:2376');
      expect(temporary.env.DOCKER_HOST).toBe('tcp://docker.test:2376');
      expect(persistent.args).not.toContain('DOCKER_HOST');
      expect(temporary.args).not.toContain('DOCKER_HOST');
    } finally {
      if (previous === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = previous;
    }
  });

  it('uses docker exec for persistent terminal turns and keeps other Docker turns ephemeral', () => {
    const work = join(dataDir, 'work', 'persistent-terminal');
    const session = join(dataDir, 'sessions', 'persistent-terminal');
    const input = run({ workPath: work, sessionPath: session, terminal: true });
    const image = 'disco-pi:test';
    const command = piCommand(runtime({ sandboxImage: image, sshxServer: 'https://sshx.test' }), input);
    const name = terminalBoxName(work, session);
    const expectedName = `disco-pi-${createHash('sha256').update(`${work}\0${session}`).digest('hex').slice(0, 12)}`;
    const turnWrapper = command.args[command.args.indexOf('-c') + 1]!;
    expect(turnWrapper).toMatch(/^echo \$\$ > \/tmp\/disco-turn-[0-9a-f-]{36}\.pid; exec pi "\$@"$/);
    const piArgs = [
      '--print',
      '--model',
      input.model,
      '--session-dir',
      '/session',
      '--continue',
      '--no-approve',
      '--append-system-prompt',
      '/session/system.md',
      '-e',
      '/session/tmux.js',
      '--',
      input.prompt.user,
    ];

    expect(name).toBe(expectedName);
    expect(command.cmd).toBe('docker');
    expect(command.args).toEqual([
      'exec',
      '-i',
      '-w',
      '/workspace',
      '-e',
      'OPENROUTER_API_KEY',
      '-e',
      'DISCO_TMUX_LABEL',
      '-e',
      'DISCO_SESSION_DIR=/session',
      '-e',
      'DISCO_SSHX_SERVER',
      name,
      'sh',
      '-c',
      turnWrapper,
      'pi',
      ...piArgs,
    ]);
    expect(command.env.OPENROUTER_API_KEY).toBe('openrouter-key');
    expect(command.env.DISCO_TMUX_LABEL).toBe(tmuxLabel(session));
    expect(command.env.DISCO_SESSION_DIR).toBe('/session');
    expect(command.env.DISCO_SSHX_SERVER).toBe('https://sshx.test');
    expect(command.stop).toBeTypeOf('function');

    for (const otherRun of [run({ terminal: true, ephemeral: true }), run()]) {
      const other = piCommand(runtime({ sandboxImage: image }), otherRun);
      expect(other.args.slice(0, 3)).toEqual(['run', '--rm', '-i']);
      expect(other.args).not.toContain('OPENROUTER_API_KEY=openrouter-key');
      expect(other.stop).toBeUndefined();
    }
  });

  it('uses a unique PID file and stop target for each persistent turn', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'disco-pi-turn-stop-'));
    const fakeDocker = join(directory, 'docker');
    const callsPath = join(directory, 'calls');
    const envPath = join(directory, 'env');
    const originalPath = process.env.PATH;
    const originalDockerHost = process.env.DOCKER_HOST;
    writeFileSync(
      fakeDocker,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${callsPath}'\nprintf '%s\\n' "$DOCKER_HOST" >> '${envPath}'\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${directory}${process.platform === 'win32' ? ';' : ':'}${originalPath ?? ''}`;
    process.env.DOCKER_HOST = 'tcp://docker-stop.test:2376';
    try {
      const commands = [
        piCommand(runtime({ sandboxImage: 'disco-pi' }), run({ session: 'pid-first', terminal: true })),
        piCommand(runtime({ sandboxImage: 'disco-pi' }), run({ session: 'pid-second', terminal: true })),
      ];
      const pidFiles = commands.map((command) => {
        const wrapper = command.args[command.args.indexOf('-c') + 1]!;
        const match = wrapper.match(/\/tmp\/disco-turn-[0-9a-f-]{36}\.pid/);
        if (!match) throw new Error('persistent turn wrapper has no unique PID file');
        return match[0];
      });

      expect(pidFiles[0]).not.toBe(pidFiles[1]);
      commands.forEach((command) => command.stop?.());

      const deadline = Date.now() + 5_000;
      let calls: string[] = [];
      let stopEnvs: string[] = [];
      while (Date.now() < deadline) {
        calls = existsSync(callsPath) ? readFileSync(callsPath, 'utf8').trim().split('\n').filter(Boolean) : [];
        stopEnvs = existsSync(envPath) ? readFileSync(envPath, 'utf8').trim().split('\n').filter(Boolean) : [];
        if (calls.length >= 2 && stopEnvs.length >= 2) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      expect(calls).toHaveLength(2);
      expect(stopEnvs).toEqual(['tcp://docker-stop.test:2376', 'tcp://docker-stop.test:2376']);
      for (const pidFile of pidFiles) {
        expect(calls.some((call) => call.includes(`cat '${pidFile}'`) && call.includes(`rm -f '${pidFile}'`))).toBe(
          true,
        );
      }
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalDockerHost === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = originalDockerHost;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('calls Command.stop when spawnCommand is aborted', async () => {
    const controller = new AbortController();
    let stopCalls = 0;
    const command = {
      cmd: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 30000)'],
      env: process.env,
      cwd: process.cwd(),
      stop: () => {
        stopCalls += 1;
      },
    };
    const result = spawnCommand(command, 'pi', controller.signal, 60_000);
    setTimeout(() => controller.abort(), 50);
    await expect(result).rejects.toThrow('pi exited');
    expect(stopCalls).toBe(1);
  });

  it('creates a missing persistent terminal container without the model key', async () => {
    const image = 'disco-pi:test';
    const imageId = 'sha256:current';
    const name = terminalBoxName('/work', '/session');
    const calls: string[][] = [];
    const fake = dockerExecFake(async (args) => {
      calls.push(args);
      if (args[0] === 'inspect') {
        throw Object.assign(new Error('container inspect failed'), { stderr: `Error: No such object: ${name}` });
      }
      if (args[0] === 'image') return { stdout: `${imageId}\n`, stderr: '' };
      return { stdout: 'container-id\n', stderr: '' };
    });

    await ensureTerminalBox(runtime({ sandboxImage: image, openrouterApiKey: 'secret-key' }), name, '/work', '/session', fake);

    expect(calls).toEqual([
      ['inspect', '-f', '{{.Image}} {{.State.Running}}', name],
      ['image', 'inspect', '-f', '{{.Id}}', image],
      expectedCreateArgs(image, name, '/work', '/session'),
    ]);
    expect(JSON.stringify(calls[2])).not.toContain('OPENROUTER_API_KEY');
    expect(JSON.stringify(calls[2])).not.toContain('secret-key');
  });

  it('pulls an uncached sandbox image before creating a persistent terminal container', async () => {
    const image = 'disco-pi:test';
    const imageId = 'sha256:pulled';
    const name = terminalBoxName('/work', '/session');
    const calls: { args: string[]; options: DockerExecOptions }[] = [];
    let imageInspections = 0;
    const fake = dockerExecFake(async (args, options) => {
      calls.push({ args, options });
      if (args[0] === 'inspect') {
        throw Object.assign(new Error('container inspect failed'), { stderr: `Error: No such object: ${name}` });
      }
      if (args[0] === 'image') {
        imageInspections += 1;
        if (imageInspections === 1) {
          throw Object.assign(new Error('image inspect failed'), { stderr: `Error: No such image: ${image}` });
        }
        return { stdout: `${imageId}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await ensureTerminalBox(runtime({ sandboxImage: image }), name, '/work', '/session', fake);

    expect(calls.map(({ args }) => args)).toEqual([
      ['inspect', '-f', '{{.Image}} {{.State.Running}}', name],
      ['image', 'inspect', '-f', '{{.Id}}', image],
      ['pull', image],
      ['image', 'inspect', '-f', '{{.Id}}', image],
      expectedCreateArgs(image, name, '/work', '/session'),
    ]);
    expect(calls[2]?.options.timeout).toBe(10 * 60_000);
  });

  it('reuses a running persistent terminal container with the current image', async () => {
    const image = 'disco-pi:test';
    const imageId = 'sha256:current';
    const name = terminalBoxName('/work', '/session');
    const calls: string[][] = [];
    const fake = dockerExecFake(async (args) => {
      calls.push(args);
      return args[0] === 'inspect'
        ? { stdout: `${imageId} true\n`, stderr: '' }
        : { stdout: `${imageId}\n`, stderr: '' };
    });

    await ensureTerminalBox(runtime({ sandboxImage: image }), name, '/work', '/session', fake);

    expect(calls).toEqual([
      ['inspect', '-f', '{{.Image}} {{.State.Running}}', name],
      ['image', 'inspect', '-f', '{{.Id}}', image],
    ]);
  });

  it.each([
    ['stale image', 'sha256:old true'],
    ['stopped container', 'sha256:current false'],
  ])('recreates a persistent terminal container with a %s', async (_label, containerState) => {
    const image = 'disco-pi:test';
    const imageId = 'sha256:current';
    const name = terminalBoxName('/work', '/session');
    const calls: string[][] = [];
    const fake = dockerExecFake(async (args) => {
      calls.push(args);
      if (args[0] === 'inspect') return { stdout: `${containerState}\n`, stderr: '' };
      if (args[0] === 'image') return { stdout: `${imageId}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    });

    await ensureTerminalBox(runtime({ sandboxImage: image }), name, '/work', '/session', fake);

    expect(calls).toEqual([
      ['inspect', '-f', '{{.Image}} {{.State.Running}}', name],
      ['image', 'inspect', '-f', '{{.Id}}', image],
      ['rm', '-f', name],
      expectedCreateArgs(image, name, '/work', '/session'),
    ]);
  });

  it('accepts a concurrently-created running terminal container', async () => {
    const image = 'disco-pi:test';
    const imageId = 'sha256:current';
    const name = terminalBoxName('/work', '/session');
    let inspections = 0;
    const fake = dockerExecFake(async (args) => {
      if (args[0] === 'inspect') {
        inspections += 1;
        if (inspections === 1) {
          throw Object.assign(new Error('container inspect failed'), { stderr: `Error: No such object: ${name}` });
        }
        return { stdout: `${imageId} true\n`, stderr: '' };
      }
      if (args[0] === 'image') return { stdout: `${imageId}\n`, stderr: '' };
      if (args[0] === 'run') {
        throw Object.assign(new Error('docker run failed'), { stderr: 'Conflict: name is already in use' });
      }
      throw new Error('unexpected docker command');
    });

    await expect(ensureTerminalBox(runtime({ sandboxImage: image }), name, '/work', '/session', fake)).resolves.toBe(
      undefined,
    );
  });

  it('replaces a planted tmux extension symlink without changing its target', () => {
    const directory = mkdtempSync(join(tmpdir(), 'disco-pi-symlink-'));
    try {
      const sessionPath = join(directory, 'session');
      const outsidePath = join(directory, 'outside.js');
      const extensionPath = join(sessionPath, 'tmux.js');
      mkdirSync(sessionPath);
      writeFileSync(outsidePath, 'outside content');
      symlinkSync(outsidePath, extensionPath);

      piCommand(
        runtime({ dataDir: directory }),
        run({ sessionPath, terminal: true }),
      );

      expect(lstatSync(extensionPath).isSymbolicLink()).toBe(false);
      expect(readFileSync(extensionPath, 'utf8')).toContain('registerTmuxTool');
      expect(readFileSync(outsidePath, 'utf8')).toBe('outside content');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps GitHub, alphaXiv and X credentials out of the child environment', () => {
    const rt = runtime({
      githubToken: 'github-secret',
      alphaxivApiKey: 'alphaxiv-secret',
      abliterationApiKey: 'abliteration-secret',
      xBearerToken: 'x-bearer-secret',
    });
    const commands = [piCommand(rt, run()), agyCommand(rt, run(), 120_000)];
    for (const command of commands) {
      expect(command.env).not.toHaveProperty('GITHUB_TOKEN');
      expect(command.env).not.toHaveProperty('ALPHAXIV_API_KEY');
      expect(command.env).not.toHaveProperty('X_BEARER_TOKEN');
      expect(JSON.stringify(command.env)).not.toContain('github-secret');
      expect(JSON.stringify(command.env)).not.toContain('alphaxiv-secret');
      expect(command.env).not.toHaveProperty('ABLITERATION_API_KEY');
      expect(JSON.stringify(command.env)).not.toContain('abliteration-secret');
      expect(JSON.stringify(command.env)).not.toContain('x-bearer-secret');
    }
  });

  it('passes the selected effort before the user prompt', () => {
    const command = piCommand(runtime(), run({ effort: 'high' }));
    const separator = command.args.indexOf('--');
    expect(command.args.slice(separator - 2, separator)).toEqual(['--thinking', 'high']);
  });

  it('omits the thinking flag when effort is undefined', () => {
    expect(piCommand(runtime(), run()).args).not.toContain('--thinking');
  });

  it('omits continue for an ephemeral sandbox run and mounts its temporary paths', () => {
    const tempDir = join(dataDir, 'tmp');
    mkdirSync(tempDir, { recursive: true });
    const workPath = mkdtempSync(join(tempDir, 'eph-work-'));
    const sessionPath = mkdtempSync(join(tempDir, 'eph-session-'));
    try {
      const command = piCommand(
        runtime({ sandboxImage: 'disco-pi' }),
        run({ ephemeral: true, workPath, sessionPath }),
      );
      expect(command.args).not.toContain('--continue');
      expect(command.args).toContain(`${workPath}:/workspace`);
      expect(command.args).toContain(`${sessionPath}:/session`);
    } finally {
      rmSync(workPath, { recursive: true, force: true });
      rmSync(sessionPath, { recursive: true, force: true });
    }
  });

  it('does not rewrite an unchanged system prompt and updates it when changed', () => {
    const input = run({ session: 'stable-system' });
    piCommand(runtime(), input);
    const systemPath = join(dataDir, 'sessions', input.session, 'system.md');
    const oldTime = new Date('2001-01-01T00:00:00Z');
    utimesSync(systemPath, oldTime, oldTime);
    const unchangedMtime = statSync(systemPath).mtimeMs;

    piCommand(runtime(), input);
    expect(statSync(systemPath).mtimeMs).toBe(unchangedMtime);

    piCommand(runtime(), { ...input, prompt: { ...input.prompt, system: 'UPDATED SYSTEM' } });
    expect(readFileSync(systemPath, 'utf8')).toBe('UPDATED SYSTEM');
    expect(statSync(systemPath).mtimeMs).not.toBe(unchangedMtime);
  });
});

describe('agyModel', () => {
  it('strips only the OpenRouter prefix', () => {
    expect(agyModel('openrouter/prime-intellect/intellect-4')).toBe('prime-intellect/intellect-4');
    expect(agyModel('prime-intellect/intellect-4')).toBe('prime-intellect/intellect-4');
  });

  it('maps the OpenRouter Grok alias to an Antigravity Gemini API model URL', () => {
    const model = 'openrouter/~x-ai/grok-latest';
    expect(agyModel(model)).toBe('~x-ai/grok-latest');
    const command = agyCommand(runtime(), run({ model }), 120_000);
    const settings = JSON.parse(command.args[command.args.indexOf('--settings') + 1]!);
    expect(settings.customModelsConfig.customModels.m.modelName).toBe('gemini-api://~x-ai/grok-latest');
  });
});

describe('agyCommand', () => {
  it('builds the host command, keeps system and user prompts separate, and creates per-session homes', () => {
    const oldEnv = {
      DISCORD_TOKEN_TEST: process.env.DISCORD_TOKEN_TEST,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      LINEAR_API_KEY: process.env.LINEAR_API_KEY,
    };
    process.env.DISCORD_TOKEN_TEST = 'discord-secret';
    process.env.GITHUB_TOKEN = 'github-secret';
    process.env.LINEAR_API_KEY = 'linear-secret';
    try {
      const rt = runtime();
      const input = run();
      const command = agyCommand(rt, input, 120_999);
      expect(command.cmd).toBe(rt.agyBin);
      expect(command.args).toContain('--continue');
      expect(command.args).not.toContain('--effort');
      expect(command.args).toContain('--dangerously-skip-permissions');
      expect(command.args).toContain('--no-server');
      expect(command.args).toContain('--output-format');
      expect(command.args[command.args.indexOf('--output-format') + 1]).toBe('json');
      expect(command.args[command.args.indexOf('--print-timeout') + 1]).toBe('120s');
      expect(command.args[command.args.indexOf('-p') + 1]).toBe(input.prompt.user);
      expect(command.args[command.args.indexOf('--model') + 1]).toBe('m');
      const settings = JSON.parse(command.args[command.args.indexOf('--settings') + 1]!);
      expect(settings).toEqual({
        modelProvider: 'gemini',
        customModelsConfig: {
          customModels: {
            m: {
              modelName: 'gemini-api://prime-intellect/intellect-4',
              label: 'prime-intellect/intellect-4',
              toolFormatterType: 'TOOL_FORMATTER_TYPE_NONE',
            },
          },
        },
      });
      expect(Object.keys(command.env).sort()).toEqual(['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'HOME', 'PATH']);
      expect(command.env.GEMINI_API_KEY).toBe('openrouter-key');
      expect(command.env.GOOGLE_GEMINI_BASE_URL).toBe(rt.agyBaseUrl);
      expect(command.env.HOME).toBe(join(dataDir, 'sessions', input.session, 'agy-home'));
      expect(command.cwd).toBe(join(dataDir, 'work', input.workdir));
      const agents = readFileSync(join(command.env.HOME!, '.gemini', 'config', 'AGENTS.md'), 'utf8');
      expect(agents).toBe(input.prompt.system);
      expect(agents).not.toContain(input.prompt.user);
      expect(readFileSync(join(command.env.HOME!, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')).toBe(
        '{"enableTelemetry":false}',
      );
      const other = agyCommand(rt, { ...input, session: 'another-session' }, 120_000);
      expect(other.env.HOME).not.toBe(command.env.HOME);
    } finally {
      for (const [key, value] of Object.entries(oldEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('maps off effort to agy low', () => {
    const command = agyCommand(runtime(), run({ effort: 'off' }), 120_000);
    expect(command.args.slice(0, 2)).toEqual(['--effort', 'low']);
  });

  it('maps minimal effort to agy low', () => {
    const command = agyCommand(runtime(), run({ effort: 'minimal' }), 120_000);
    expect(command.args.slice(0, 2)).toEqual(['--effort', 'low']);
  });

  it('preserves an existing telemetry settings file', () => {
    const home = join(dataDir, 'sessions', 'existing', 'agy-home');
    const settingsPath = join(home, '.gemini', 'antigravity-cli', 'settings.json');
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(settingsPath, '{"enableTelemetry":true}');
    agyCommand(runtime(), run({ session: 'existing' }), 120_000);
    expect(readFileSync(settingsPath, 'utf8')).toBe('{"enableTelemetry":true}');
  });

  it('does not rewrite an unchanged AGENTS.md and updates it when changed', () => {
    const input = run({ session: 'stable-agents' });
    const first = agyCommand(runtime(), input, 120_000);
    const systemPath = join(first.env.HOME!, '.gemini', 'config', 'AGENTS.md');
    const oldTime = new Date('2001-01-01T00:00:00Z');
    utimesSync(systemPath, oldTime, oldTime);
    const unchangedMtime = statSync(systemPath).mtimeMs;

    agyCommand(runtime(), input, 120_000);
    expect(statSync(systemPath).mtimeMs).toBe(unchangedMtime);

    agyCommand(runtime(), { ...input, prompt: { ...input.prompt, system: 'UPDATED SYSTEM' } }, 120_000);
    expect(readFileSync(systemPath, 'utf8')).toBe('UPDATED SYSTEM');
    expect(statSync(systemPath).mtimeMs).not.toBe(unchangedMtime);
  });

  it('builds a sandbox command with agy as entrypoint and mounted session home', () => {
    const command = agyCommand(runtime({ sandboxImage: 'disco-pi' }), run(), 120_000);
    expect(command.cmd).toBe('docker');
    expect(command.args).toContain('--entrypoint');
    expect(command.args[command.args.indexOf('--entrypoint') + 1]).toBe('agy');
    expect(command.args).toContain('-w');
    expect(command.args[command.args.indexOf('-w') + 1]).toBe('/workspace');
    expect(command.args).toContain('-e');
    expect(command.args).toContain('HOME=/agyhome');
    expect(command.args).toContain('-v');
    expect(command.args).toContain(`${join(dataDir, 'work', 'work')}:/workspace`);
    expect(command.args).toContain(`${join(dataDir, 'sessions', 'session', 'agy-home')}:/agyhome`);
  });

  it('uses the provided work path for the sandbox cwd and workspace mount', () => {
    const workPath = join(dataDir, 'tmp', 'frontend-work');
    const command = agyCommand(runtime({ sandboxImage: 'disco-pi' }), run({ workPath }), 120_000);
    expect(command.cwd).toBe(workPath);
    expect(command.args).toContain(`${workPath}:/workspace`);
    expect(command.args).not.toContain(`${join(dataDir, 'work', 'work')}:/workspace`);
  });

  it('omits continue for an ephemeral sandbox run and mounts its temporary paths', () => {
    const tempDir = join(dataDir, 'tmp');
    mkdirSync(tempDir, { recursive: true });
    const workPath = mkdtempSync(join(tempDir, 'eph-work-'));
    const sessionPath = mkdtempSync(join(tempDir, 'eph-session-'));
    try {
      const command = agyCommand(
        runtime({ sandboxImage: 'disco-pi' }),
        run({ ephemeral: true, workPath, sessionPath }),
        120_000,
      );
      expect(command.args).not.toContain('--continue');
      expect(command.args).toContain(`${workPath}:/workspace`);
      expect(command.args).toContain(`${join(sessionPath, 'agy-home')}:/agyhome`);
    } finally {
      rmSync(workPath, { recursive: true, force: true });
      rmSync(sessionPath, { recursive: true, force: true });
    }
  });
});

describe('ephemeral runHarness', () => {
  const runnerFor = (name: HarnessName, runner: (rt: Runtime, run: AgentRun) => Promise<string>) =>
    name === 'pi' ? { pi: runner } : { agy: runner };

  it('uses absolute temporary paths with a relative data directory', async () => {
    const paths: string[] = [];
    const runner = async (_rt: Runtime, input: AgentRun) => {
      paths.push(input.sessionPath!, input.workPath!);
      return 'done';
    };
    const relativeDataDir = relative(process.cwd(), dataDir);

    await expect(
      runHarness(
        runtime({ dataDir: relativeDataDir }),
        'pi',
        run({ ephemeral: true }),
        runnerFor('pi', runner),
      ),
    ).resolves.toBe('done');

    expect(paths).toHaveLength(2);
    expect(paths.every(isAbsolute)).toBe(true);
  });

  it('removes orphaned ephemeral directories and ignores a missing temp directory', () => {
    const cleanupRoot = mkdtempSync(join(tmpdir(), 'disco-clean-eph-'));
    const tempDir = join(cleanupRoot, 'tmp');
    const staleDir = join(tempDir, 'eph-stale');
    const staleFile = join(tempDir, 'eph-file');
    const keptDir = join(tempDir, 'other');
    mkdirSync(staleDir, { recursive: true });
    mkdirSync(keptDir, { recursive: true });
    writeFileSync(staleFile, 'stale');

    try {
      cleanEphemeralDirs(cleanupRoot);
      cleanEphemeralDirs(join(cleanupRoot, 'missing'));

      expect(existsSync(staleDir)).toBe(false);
      expect(existsSync(staleFile)).toBe(false);
      expect(existsSync(keptDir)).toBe(true);
    } finally {
      rmSync(cleanupRoot, { recursive: true, force: true });
    }
  });

  it.each(['pi', 'agy'] as const)('creates private temporary paths and removes them after %s succeeds', async (name) => {
    let paths: string[] = [];
    const runner = async (_rt: Runtime, input: AgentRun) => {
      paths = [input.sessionPath!, input.workPath!];
      expect(input.ephemeral).toBe(true);
      expect(paths.every((path) => path.startsWith(join(dataDir, 'tmp', 'eph-')))).toBe(true);
      expect(paths.every(existsSync)).toBe(true);
      expect(paths.every((path) => (statSync(path).mode & 0o777) === 0o700)).toBe(true);
      return 'done';
    };

    await expect(runHarness(runtime(), name, run({ ephemeral: true }), runnerFor(name, runner))).resolves.toBe('done');
    expect(paths.every((path) => !existsSync(path))).toBe(true);
  });

  it.each(['pi', 'agy'] as const)('removes temporary paths after %s fails', async (name) => {
    let paths: string[] = [];
    const runner = async (_rt: Runtime, input: AgentRun) => {
      paths = [input.sessionPath!, input.workPath!];
      expect(paths.every(existsSync)).toBe(true);
      throw new Error('agent failed');
    };

    await expect(runHarness(runtime(), name, run({ ephemeral: true }), runnerFor(name, runner))).rejects.toThrow(
      'agent failed',
    );
    expect(paths.every((path) => !existsSync(path))).toBe(true);
  });

  it.skipIf(!hasTmux)('kills the host tmux server after an ephemeral Pi terminal run', async () => {
    let label = '';
    const runner = async (_rt: Runtime, input: AgentRun) => {
      label = tmuxLabel(input.sessionPath!);
      execFileSync('tmux', ['-L', label, 'new-session', '-d', '-s', 'main']);
      return 'done';
    };
    await expect(
      runHarness(runtime(), 'pi', run({ ephemeral: true, terminal: true }), { pi: runner }),
    ).resolves.toBe('done');
    expect(() => execFileSync('tmux', ['-L', label, 'has-session'], { stdio: 'ignore' })).toThrow();
  });
});

describe('removeThreadBoxes', () => {
  it('removes only boxes mounted to exact matching thread session suffixes and skips failed inspections', async () => {
    const threadId = '1581273852506280027';
    const sources: Record<string, string> = {
      direct: `/var/lib/disco/sessions/disco-${threadId}`,
      engineer: `/var/lib/disco/sessions/disco-engineer-${threadId}`,
      suffix: `/var/lib/disco/sessions/disco-${threadId}5`,
      prefix: `/var/lib/disco/sessions/disco-9${threadId}`,
    };
    const calls: string[][] = [];
    const fake = dockerExecFake(async (args) => {
      calls.push(args);
      if (args[0] === 'ps') {
        return { stdout: `${Object.keys(sources).join('\n')}\nbroken\n`, stderr: '' };
      }
      if (args[0] === 'inspect') {
        const name = args[3]!;
        if (name === 'broken') throw new Error('inspect failed');
        return { stdout: sources[name]!, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(removeThreadBoxes(threadId, fake)).resolves.toEqual(['direct', 'engineer']);
    expect(calls.filter((args) => args[0] === 'rm').map((args) => args[2])).toEqual(['direct', 'engineer']);
  });

  it('does not call Docker for a non-numeric thread id', async () => {
    const fake = dockerExecFake(async () => {
      throw new Error('Docker should not be called');
    });
    await expect(removeThreadBoxes('not-a-thread', fake)).resolves.toEqual([]);
  });
});

describe('stopThreadTerminals', () => {
  it('ignores invalid thread ids and missing session directories', async () => {
    const missing = join(dataDir, 'missing-thread-sessions');
    await expect(stopThreadTerminals(missing, 'not-a-thread')).resolves.toBeUndefined();
    await expect(stopThreadTerminals(missing, '1581273852506280027')).resolves.toBeUndefined();
  });

  it.skipIf(!hasTmux)('stops only matching thread tmux terminals and keeps session directories', async () => {
    const threadId = '1581273852506280027';
    const sessionsDir = mkdtempSync(join(tmpdir(), 'disco-stop-thread-'));
    const matching = join(sessionsDir, `disco-engineer-${threadId}`);
    const other = join(sessionsDir, `disco-engineer-${threadId}5`);
    mkdirSync(matching);
    mkdirSync(other);
    const matchingLabel = tmuxLabel(matching);
    const otherLabel = tmuxLabel(other);
    execFileSync('tmux', ['-L', matchingLabel, 'new-session', '-d', '-s', 'main']);
    execFileSync('tmux', ['-L', otherLabel, 'new-session', '-d', '-s', 'main']);
    try {
      await stopThreadTerminals(sessionsDir, threadId);
      expect(() => execFileSync('tmux', ['-L', matchingLabel, 'has-session'], { stdio: 'ignore' })).toThrow();
      expect(() => execFileSync('tmux', ['-L', otherLabel, 'has-session'], { stdio: 'ignore' })).not.toThrow();
      expect(existsSync(matching)).toBe(true);
      expect(existsSync(other)).toBe(true);
    } finally {
      for (const label of [matchingLabel, otherLabel]) {
        try {
          execFileSync('tmux', ['-L', label, 'kill-server'], { stdio: 'ignore' });
        } catch {}
      }
      rmSync(sessionsDir, { recursive: true, force: true });
    }
  });
});

describe('parseAgy', () => {
  it('returns trimmed successful responses and tolerates leading non-JSON lines', () => {
    expect(parseAgy('notice: starting\n{"conversation_id":"c","status":"SUCCESS","response":"  done  "}')).toBe('done');
  });

  it('throws the agy error or status for unsuccessful outputs', () => {
    expect(() => parseAgy('{"status":"ERROR","error":"request failed"}')).toThrow('agy: request failed');
    expect(() => parseAgy('{"status":"ERROR"}')).toThrow('agy: ERROR');
  });
});

describe('route harness', () => {
  const routeHarness = (channel?: HarnessName, bot?: HarnessName, fallback?: HarnessName): HarnessName | undefined => {
    const fleet = parseFleet({
      bots: [
        {
          name: 'bot',
          tokenEnv: 'TOKEN',
          role: 'builder',
          ...(bot ? { harness: bot } : {}),
          channels: [{ channelId: 'channel', always: true, ...(channel ? { harness: channel } : {}) }],
        },
      ],
      defaults: { ...(fallback ? { harness: fallback } : {}) },
    });
    return route(
      {
        id: '1', bot: 'bot', guildId: 'guild', channelId: 'channel', parentChannelId: 'channel',
        threadId: null, userId: 'user', userName: 'user', text: 'hi', attachments: [], hops: 0,
      },
      fleet,
      true,
    )?.harness;
  };

  it('uses channel, bot, defaults, then pi precedence', () => {
    expect(routeHarness('agy', 'pi', 'pi')).toBe('agy');
    expect(routeHarness(undefined, 'pi', 'agy')).toBe('pi');
    expect(routeHarness(undefined, undefined, 'agy')).toBe('agy');
    expect(routeHarness()).toBe('pi');
    expect(HARNESSES).toEqual(['pi', 'agy']);
  });

  it('rejects unsupported harness values', () => {
    expect(() => parseFleet({
      bots: [{ name: 'bot', tokenEnv: 'TOKEN', role: 'builder', channels: [] }],
      defaults: { harness: 'codex' },
    })).toThrow();
  });
});

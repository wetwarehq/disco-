import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  constants,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Runtime } from '../fleet/config.js';
import { spawnCommand, type AgentRun, type Command } from './run.js';

export type { AgentRun, Command, PiRun } from './run.js';

export function tmuxLabel(sessionDir: string): string {
  return createHash('sha256').update(sessionDir).digest('hex').slice(0, 12);
}

export function terminalBoxName(work: string, session: string): string {
  return `disco-pi-${createHash('sha256').update(work).update('\0').update(session).digest('hex').slice(0, 12)}`;
}

type ExecFileAsync = (
  file: string,
  args: string[],
  options: { encoding: 'utf8'; maxBuffer: number; timeout: number },
) => Promise<{ stdout: string; stderr: string }>;

const execFileAsync = promisify(execFile) as ExecFileAsync;

function execErrorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const stderr = 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
  return `${error.message} ${stderr}`;
}

async function inspectTerminalBox(
  name: string,
  execFileImpl: ExecFileAsync,
): Promise<{ imageId: string; running: boolean } | undefined> {
  try {
    const result = await execFileImpl(
      'docker',
      ['inspect', '-f', '{{.Image}} {{.State.Running}}', name],
      { encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 10_000 },
    );
    const [imageId, running] = result.stdout.trim().split(/\s+/);
    if (!imageId || (running !== 'true' && running !== 'false')) {
      throw new Error('docker inspect returned unexpected terminal container state');
    }
    return { imageId, running: running === 'true' };
  } catch (error) {
    if (/no such (?:object|container)/i.test(execErrorText(error))) return undefined;
    throw error;
  }
}

function createTerminalBoxArgs(rt: Runtime, name: string, work: string, session: string): string[] {
  const user = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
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
    user,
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
    rt.sandboxImage!,
    'infinity',
  ];
}

export async function ensureTerminalBox(
  rt: Runtime,
  name: string,
  work: string,
  session: string,
  execFileImpl: ExecFileAsync = execFileAsync,
): Promise<void> {
  if (!rt.sandboxImage) throw new Error('sandbox image is required for a terminal container');
  const options = { encoding: 'utf8' as const, maxBuffer: 1024 * 1024, timeout: 10_000 };
  const existing = await inspectTerminalBox(name, execFileImpl);
  const imageArgs = ['image', 'inspect', '-f', '{{.Id}}', rt.sandboxImage];
  let imageResult: { stdout: string; stderr: string };
  try {
    imageResult = await execFileImpl('docker', imageArgs, options);
  } catch (error) {
    if (!/no such (?:image|object)/i.test(execErrorText(error))) throw error;
    await execFileImpl(
      'docker',
      ['pull', rt.sandboxImage],
      { ...options, maxBuffer: 10 * 1024 * 1024, timeout: 10 * 60_000 },
    );
    imageResult = await execFileImpl('docker', imageArgs, options);
  }
  const imageId = imageResult.stdout.trim();
  if (!imageId) throw new Error('docker image inspect returned an empty image id');
  if (existing?.running && existing.imageId === imageId) return;
  if (existing) await execFileImpl('docker', ['rm', '-f', name], options);

  try {
    await execFileImpl('docker', createTerminalBoxArgs(rt, name, work, session), options);
  } catch (error) {
    if (!/already in use/i.test(execErrorText(error))) throw error;
    const concurrent = await inspectTerminalBox(name, execFileImpl);
    if (concurrent?.running && concurrent.imageId === imageId) return;
    throw error;
  }
}

function stopTerminalTurn(name: string, pidFile: string, env: NodeJS.ProcessEnv): void {
  try {
    execFile(
      'docker',
      [
        'exec',
        name,
        'sh',
        '-c',
        `kill -TERM "$(cat '${pidFile}' 2>/dev/null)" 2>/dev/null; rm -f '${pidFile}'`,
      ],
      { timeout: 10_000, env },
      () => undefined,
    );
  } catch {}
}

function writeFileNoFollow(path: string, content: string, mode = 0o600): void {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = fstatSync(descriptor);
    if (info.isFile() && (info.mode & 0o777) === mode && readFileSync(descriptor, 'utf8') === content) return;
  } catch {} finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {}
    }
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode });
    renameSync(temporary, path);
  } finally {
    try {
      unlinkSync(temporary);
    } catch {}
  }
}

/**
 * Builds the Pi command. Pi's tools run shell commands, so the child gets only
 * the model key: Discord, GitHub, Linear and X tokens never reach it. With
 * `sandboxImage` set, Pi runs in a container that sees only its working folder
 * and session folder.
 */
export function piCommand(rt: Runtime, run: AgentRun): Command {
  const work = run.workPath ?? resolve(rt.dataDir, 'work', run.workdir);
  const session = run.sessionPath ?? resolve(rt.dataDir, 'sessions', run.session);
  mkdirSync(work, { recursive: true });
  mkdirSync(session, { recursive: true });
  const systemPath = join(session, 'system.md');
  writeFileNoFollow(systemPath, run.prompt.system);
  const terminalLabel = run.terminal ? tmuxLabel(session) : undefined;
  const terminalPath = join(session, 'tmux.js');
  if (terminalLabel) {
    const terminalExtension = readFileSync(new URL('./tmux-extension.js', import.meta.url), 'utf8');
    writeFileNoFollow(terminalPath, terminalExtension);
  }
  const inBox = Boolean(rt.sandboxImage);
  const sessionPath = inBox ? '/session' : session;
  const piArgs = [
    '--print',
    '--model', run.model,
    '--session-dir', sessionPath,
    ...(!run.ephemeral ? ['--continue'] : []),
    '--no-approve',
    '--append-system-prompt', `${sessionPath}/system.md`,
    ...(terminalLabel ? ['-e', `${sessionPath}/tmux.js`] : []),
    ...(run.effort !== undefined ? ['--thinking', run.effort] : []),
    '--', run.prompt.user,
  ];
  const dockerClientEnv: NodeJS.ProcessEnv = {};
  if (inBox) {
    const clientKeys = [
      'DOCKER_HOST',
      'DOCKER_CONTEXT',
      'DOCKER_CONFIG',
      'DOCKER_TLS_VERIFY',
      'DOCKER_CERT_PATH',
    ] as const;
    for (const key of clientKeys) {
      if (process.env[key] !== undefined) dockerClientEnv[key] = process.env[key];
    }
  }
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    ...dockerClientEnv,
    OPENROUTER_API_KEY: rt.openrouterApiKey,
    ...(terminalLabel ? { DISCO_TMUX_LABEL: terminalLabel } : {}),
    ...(terminalLabel ? { DISCO_SESSION_DIR: sessionPath } : {}),
    ...(terminalLabel && rt.sshxServer ? { DISCO_SSHX_SERVER: rt.sshxServer } : {}),
    ...(!inBox && process.env.TMUX_TMPDIR ? { TMUX_TMPDIR: process.env.TMUX_TMPDIR } : {}),
  };
  if (!inBox) return { cmd: rt.piBin, args: piArgs, env, cwd: work };
  if (run.terminal && !run.ephemeral) {
    const boxName = terminalBoxName(work, session);
    const turnPidFile = `/tmp/disco-turn-${randomUUID()}.pid`;
    return {
      cmd: 'docker',
      args: [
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
        ...(rt.sshxServer ? ['-e', 'DISCO_SSHX_SERVER'] : []),
        boxName,
        'sh',
        '-c',
        `echo $$ > ${turnPidFile}; exec pi "$@"`,
        'pi',
        ...piArgs,
      ],
      env,
      cwd: work,
      stop: () => stopTerminalTurn(boxName, turnPidFile, env),
    };
  }
  return {
    cmd: 'docker',
    args: [
      'run', '--rm', '-i',
      '--memory', '2g', '--cpus', '1.5', '--pids-limit', '512',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      // Run as the daemon's user so files in the mounted folders stay owned by it.
      '--user', `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      '-e', 'HOME=/tmp',
      '-e', 'OPENROUTER_API_KEY',
      ...(terminalLabel ? ['-e', 'DISCO_TMUX_LABEL'] : []),
      ...(terminalLabel ? ['-e', 'DISCO_SESSION_DIR=/session'] : []),
      ...(terminalLabel && rt.sshxServer ? ['-e', 'DISCO_SSHX_SERVER'] : []),
      '-v', `${work}:/workspace`,
      '-v', `${session}:/session`,
      rt.sandboxImage!,
      ...piArgs,
    ],
    env,
    cwd: work,
  };
}

export function runPi(rt: Runtime, run: AgentRun, timeoutMs = 30 * 60_000): Promise<string> {
  const work = run.workPath ?? resolve(rt.dataDir, 'work', run.workdir);
  const session = run.sessionPath ?? resolve(rt.dataDir, 'sessions', run.session);
  const command = piCommand(rt, run);
  if (rt.sandboxImage && run.terminal && !run.ephemeral) {
    return ensureTerminalBox(rt, terminalBoxName(work, session), work, session).then(() =>
      spawnCommand(command, 'pi', run.signal, timeoutMs, run.onActivity),
    );
  }
  return spawnCommand(command, 'pi', run.signal, timeoutMs, run.onActivity);
}

export async function removeThreadBoxes(
  threadId: string,
  execFileImpl: ExecFileAsync = execFileAsync,
): Promise<string[]> {
  if (!/^\d{1,25}$/.test(threadId)) return [];
  const options = { encoding: 'utf8' as const, maxBuffer: 1024 * 1024, timeout: 10_000 };
  const containers = await execFileImpl(
    'docker',
    ['ps', '-a', '--filter', 'name=disco-pi-', '--format', '{{.Names}}'],
    options,
  );
  const removed: string[] = [];
  for (const name of containers.stdout.split('\n').map((entry) => entry.trim()).filter(Boolean)) {
    let sessionPath: string;
    try {
      const inspected = await execFileImpl(
        'docker',
        ['inspect', '-f', '{{range .Mounts}}{{if eq .Destination "/session"}}{{.Source}}{{end}}{{end}}', name],
        options,
      );
      sessionPath = inspected.stdout.trim();
    } catch {
      continue;
    }
    if (!basename(sessionPath).endsWith(`-${threadId}`)) continue;
    await execFileImpl('docker', ['rm', '-f', name], options);
    removed.push(name);
  }
  return removed;
}

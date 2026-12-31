import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Runtime } from '../fleet/config.js';
import { spawnCommand, type AgentRun, type Command } from './run.js';

export type { AgentRun, Command, PiRun } from './run.js';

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
  if (!existsSync(systemPath) || readFileSync(systemPath, 'utf8') !== run.prompt.system) {
    writeFileSync(systemPath, run.prompt.system);
  }
  const terminalLabel = run.terminal
    ? createHash('sha256').update(session).digest('hex').slice(0, 12)
    : undefined;
  const terminalPath = join(session, 'tmux.js');
  if (run.terminal) {
    const terminalExtension = readFileSync(new URL('./tmux-extension.js', import.meta.url), 'utf8');
    if (!existsSync(terminalPath) || readFileSync(terminalPath, 'utf8') !== terminalExtension) {
      writeFileSync(terminalPath, terminalExtension);
    }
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
    ...(run.terminal ? ['-e', `${sessionPath}/tmux.js`] : []),
    ...(run.effort !== undefined ? ['--thinking', run.effort] : []),
    '--', run.prompt.user,
  ];
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    OPENROUTER_API_KEY: rt.openrouterApiKey,
    ...(terminalLabel ? { DISCO_TMUX_LABEL: terminalLabel } : {}),
  };
  if (!inBox) return { cmd: rt.piBin, args: piArgs, env, cwd: work };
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
  return spawnCommand(piCommand(rt, run), 'pi', run.signal, timeoutMs, run.onActivity);
}

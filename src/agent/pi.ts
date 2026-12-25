import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Runtime } from '../fleet/config.js';
import type { Prompt } from './prompt.js';

export interface PiRun {
  workdir: string;
  session: string;
  model: string;
  prompt: Prompt;
  signal?: AbortSignal;
}

export interface Command {
  cmd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
}

/**
 * Builds the Pi command. Pi's tools run shell commands, so the child gets only
 * the model key: Discord, GitHub and Linear tokens never reach it. With
 * `sandboxImage` set, Pi runs in a container that sees only its working folder
 * and session folder.
 */
export function piCommand(rt: Runtime, run: PiRun): Command {
  const work = resolve(rt.dataDir, 'work', run.workdir);
  const session = resolve(rt.dataDir, 'sessions', run.session);
  mkdirSync(work, { recursive: true });
  mkdirSync(session, { recursive: true });
  writeFileSync(join(session, 'system.md'), run.prompt.system);
  const inBox = Boolean(rt.sandboxImage);
  const sessionPath = inBox ? '/session' : session;
  const piArgs = [
    '--print',
    '--model', run.model,
    '--session-dir', sessionPath,
    '--continue',
    '--no-approve',
    '--append-system-prompt', `${sessionPath}/system.md`,
    '--', run.prompt.user,
  ];
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    OPENROUTER_API_KEY: rt.openrouterApiKey,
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
      '-v', `${work}:/workspace`,
      '-v', `${session}:/session`,
      rt.sandboxImage!,
      ...piArgs,
    ],
    env,
    cwd: work,
  };
}

export function runPi(rt: Runtime, run: PiRun, timeoutMs = 30 * 60_000): Promise<string> {
  const c = piCommand(rt, run);
  return new Promise((resolveP, reject) => {
    const child = spawn(c.cmd, c.args, { cwd: c.cwd, env: c.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const kill = () => child.kill('SIGTERM');
    const timer = setTimeout(kill, timeoutMs);
    run.signal?.addEventListener('abort', kill, { once: true });
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-4000)));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      if (code === 0 && out.trim()) resolveP(out.trim());
      else reject(new Error(`pi exited ${code ?? sig}: ${err.trim() || 'no output'}`));
    });
  });
}

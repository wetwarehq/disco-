import { spawn } from 'node:child_process';
import type { Effort } from '../router/effort.js';

export interface Command {
  cmd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
}

export interface AgentRun {
  workdir: string;
  /** Absolute working path override for isolated runs. */
  workPath?: string;
  /** Absolute session path override for isolated runs. */
  sessionPath?: string;
  session: string;
  model: string;
  effort?: Effort;
  prompt: { system: string; user: string };
  signal?: AbortSignal;
  ephemeral?: boolean;
}

export type PiRun = AgentRun;

export function spawnCommand(c: Command, label: string, signal: AbortSignal | undefined, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(c.cmd, c.args, { cwd: c.cwd, env: c.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const kill = () => child.kill('SIGTERM');
    const timer = setTimeout(kill, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
    };
    signal?.addEventListener('abort', kill, { once: true });
    if (signal?.aborted) kill();
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-4000)));
    child.on('error', (e) => {
      cleanup();
      reject(e);
    });
    child.on('close', (code, sig) => {
      cleanup();
      if (code === 0 && out.trim()) resolve(out.trim());
      else reject(new Error(`${label} exited ${code ?? sig}: ${err.trim() || 'no output'}`));
    });
  });
}

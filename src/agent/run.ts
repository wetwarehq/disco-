import { spawn } from 'node:child_process';
import type { Effort } from '../router/effort.js';

export interface Command {
  cmd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  stop?: () => void;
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
  terminal?: boolean;
  onActivity?: (chunk: string) => void;
}

export type PiRun = AgentRun;

export function spawnCommand(
  c: Command,
  label: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  onActivity?: (chunk: string) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(c.cmd, c.args, { cwd: c.cwd, env: c.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let stopping = false;
    const kill = () => {
      if (stopping) return;
      stopping = true;
      try {
        child.kill('SIGTERM');
      } finally {
        try {
          c.stop?.();
        } catch {}
      }
    };
    const timer = setTimeout(kill, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
    };
    signal?.addEventListener('abort', kill, { once: true });
    if (signal?.aborted) kill();
    child.stdout.on('data', (d: Buffer) => {
      const s = d.toString();
      out += s;
      onActivity?.(s);
    });
    child.stderr.on('data', (d: Buffer) => {
      const s = d.toString();
      err = (err + s).slice(-4000);
      onActivity?.(s);
    });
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

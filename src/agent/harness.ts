import { execFile } from 'node:child_process';
import {
  constants,
  chmodSync,
  closeSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { Runtime } from '../fleet/config.js';
import { runAgy } from './agy.js';
import { runPi, tmuxLabel } from './pi.js';
import type { AgentRun } from './run.js';

export type HarnessName = 'pi' | 'agy';
export const HARNESSES: readonly HarnessName[] = ['pi', 'agy'];
type HarnessRunner = (rt: Runtime, run: AgentRun) => Promise<string>;

export function cleanEphemeralDirs(dataDir: string): void {
  const tempDir = resolve(dataDir, 'tmp');
  let entries: string[];
  try {
    entries = readdirSync(tempDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.startsWith('eph-')) rmSync(join(tempDir, entry), { recursive: true, force: true });
  }
}

export async function withFallback(
  attempt: (model: string) => Promise<string>,
  model: string,
  fallback: string | undefined,
  signal: AbortSignal | undefined,
  onFallback: (error: unknown) => void,
): Promise<string> {
  try {
    return await attempt(model);
  } catch (error) {
    if (fallback === undefined || signal?.aborted) throw error;
    onFallback(error);
    return attempt(fallback);
  }
}

function readSshxPid(path: string): number | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(descriptor).isFile()) return undefined;
    const value = readFileSync(descriptor, 'utf8').trim();
    if (!/^[1-9]\d*$/.test(value)) return undefined;
    const pid = Number(value);
    return Number.isSafeInteger(pid) ? pid : undefined;
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {}
    }
  }
}

function isSshxProcess(pid: number, scriptPath: string): boolean {
  try {
    const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    const shellIndex = args.indexOf('--shell');
    return basename(args[0] ?? '') === 'sshx' && shellIndex >= 0 && args[shellIndex + 1] === scriptPath;
  } catch {
    return false;
  }
}

function killSshxProcesses(sessionPath: string): void {
  const directory = join(sessionPath, 'sshx');
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return;
  }
  for (const entry of entries) {
    const match = /^([A-Za-z0-9_-]{1,32})\.pid$/.exec(entry);
    if (!match) continue;
    const pid = readSshxPid(join(directory, entry));
    if (pid && isSshxProcess(pid, join(directory, `${match[1]}.sh`))) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {}
    }
  }
}

async function killTmuxServer(sessionPath: string): Promise<void> {
  const label = tmuxLabel(sessionPath);
  await new Promise<void>((resolve) => {
    try {
      execFile('tmux', ['-L', label, 'kill-server'], { timeout: 5000 }, () => resolve());
    } catch {
      resolve();
    }
  });
}

export async function stopThreadTerminals(sessionsDir: string, threadId: string): Promise<void> {
  if (!/^\d{1,25}$/.test(threadId)) return;
  let entries: string[];
  try {
    entries = readdirSync(sessionsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.endsWith(`-${threadId}`)) continue;
    const sessionPath = join(sessionsDir, entry);
    killSshxProcesses(sessionPath);
    await killTmuxServer(sessionPath);
  }
}

export async function runHarness(
  rt: Runtime,
  name: HarnessName,
  run: AgentRun,
  runners: Partial<Record<HarnessName, HarnessRunner>> = {},
): Promise<string> {
  const execute = runners[name] ?? (name === 'agy' ? runAgy : runPi);
  if (!run.ephemeral) return execute(rt, run);

  const tempDir = resolve(rt.dataDir, 'tmp');
  mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  let workPath: string | undefined;
  let sessionPath: string | undefined;
  try {
    sessionPath = mkdtempSync(join(tempDir, 'eph-'));
    chmodSync(sessionPath, 0o700);
    workPath = mkdtempSync(join(tempDir, 'eph-'));
    chmodSync(workPath, 0o700);
    return await execute(rt, { ...run, workPath, sessionPath });
  } finally {
    if (sessionPath && name === 'pi' && run.terminal && !rt.sandboxImage) {
      killSshxProcesses(sessionPath);
      await killTmuxServer(sessionPath);
    }
    if (workPath) rmSync(workPath, { recursive: true, force: true });
    if (sessionPath) rmSync(sessionPath, { recursive: true, force: true });
  }
}

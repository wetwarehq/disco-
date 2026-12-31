import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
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

async function cleanupTerminal(
  rt: Runtime,
  name: HarnessName,
  run: AgentRun,
  sessionPath: string,
  ephemeral: boolean,
): Promise<void> {
  const channel = run.terminal?.channel;
  if (name !== 'pi' || !channel || !/^\d{1,24}$/.test(channel)) return;
  const label = tmuxLabel(sessionPath);
  const snapshotDir = join(rt.dataDir, 'terminals', channel, label);
  if (rt.sandboxImage) {
    rmSync(snapshotDir, { recursive: true, force: true });
    return;
  }
  if (!ephemeral) return;
  await new Promise<void>((resolve) => {
    try {
      execFile('tmux', ['-L', label, 'kill-server'], { timeout: 5000 }, () => resolve());
    } catch {
      resolve();
    }
  });
  rmSync(snapshotDir, { recursive: true, force: true });
}

export async function runHarness(
  rt: Runtime,
  name: HarnessName,
  run: AgentRun,
  runners: Partial<Record<HarnessName, HarnessRunner>> = {},
): Promise<string> {
  const execute = runners[name] ?? (name === 'agy' ? runAgy : runPi);
  if (!run.ephemeral) {
    const sessionPath = run.sessionPath ?? resolve(rt.dataDir, 'sessions', run.session);
    try {
      return await execute(rt, run);
    } finally {
      await cleanupTerminal(rt, name, run, sessionPath, false);
    }
  }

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
    if (sessionPath) await cleanupTerminal(rt, name, run, sessionPath, true);
    if (workPath) rmSync(workPath, { recursive: true, force: true });
    if (sessionPath) rmSync(sessionPath, { recursive: true, force: true });
  }
}

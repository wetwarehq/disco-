import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Runtime } from '../fleet/config.js';
import { runAgy } from './agy.js';
import { runPi } from './pi.js';
import type { AgentRun } from './run.js';

export type HarnessName = 'pi' | 'agy';
export const HARNESSES: readonly HarnessName[] = ['pi', 'agy'];
type HarnessRunner = (rt: Runtime, run: AgentRun) => Promise<string>;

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

export async function runHarness(
  rt: Runtime,
  name: HarnessName,
  run: AgentRun,
  runners: Partial<Record<HarnessName, HarnessRunner>> = {},
): Promise<string> {
  const execute = runners[name] ?? (name === 'agy' ? runAgy : runPi);
  if (!run.ephemeral) return execute(rt, run);

  const tempDir = join(rt.dataDir, 'tmp');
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
    if (workPath) rmSync(workPath, { recursive: true, force: true });
    if (sessionPath) rmSync(sessionPath, { recursive: true, force: true });
  }
}

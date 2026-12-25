import type { Runtime } from '../fleet/config.js';
import { runAgy } from './agy.js';
import { runPi } from './pi.js';
import type { AgentRun } from './run.js';

export type HarnessName = 'pi' | 'agy';
export const HARNESSES: readonly HarnessName[] = ['pi', 'agy'];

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

export function runHarness(rt: Runtime, name: HarnessName, run: AgentRun): Promise<string> {
  return name === 'agy' ? runAgy(rt, run) : runPi(rt, run);
}

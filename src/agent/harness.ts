import type { Runtime } from '../fleet/config.js';
import { runAgy } from './agy.js';
import { runPi } from './pi.js';
import type { AgentRun } from './run.js';

export type HarnessName = 'pi' | 'agy';
export const HARNESSES: readonly HarnessName[] = ['pi', 'agy'];

export function runHarness(rt: Runtime, name: HarnessName, run: AgentRun): Promise<string> {
  return name === 'agy' ? runAgy(rt, run) : runPi(rt, run);
}

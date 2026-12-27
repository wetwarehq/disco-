import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface WaterRollInput {
  scene: string;
  rewrites: { body: string; control: string; value: number }[];
  hinge?: { control: string };
}

export interface WaterBody {
  id: string;
  name?: string;
  mass?: number;
  shape?: Record<string, unknown>;
  material?: string;
  height?: number;
  speed?: number;
  position?: number[];
  velocity?: number[];
}

export interface WaterControl {
  control: string;
  unit: string;
  value: number;
}

export interface WaterOption {
  value: number;
  universe_id: string;
}

export interface WaterRollResult {
  universe_id: string;
  xml: string;
  body: WaterBody;
  observe: Record<string, unknown>;
  unread: string[];
  controls: WaterControl[];
  options?: WaterOption[];
}

export class NoDynamicBodyError extends Error {
  constructor() {
    super('water could not read a moving body');
    this.name = 'NoDynamicBodyError';
  }
}

export interface WaterRollOptions {
  waterPath: string;
  entry?: string;
  python?: string;
  timeoutMs?: number;
  spawnFn?: typeof spawn;
}

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseResult(value: unknown): WaterRollResult {
  if (!isRecord(value)) throw new Error('water returned an invalid response');
  if (value.error === 'no dynamic body') throw new NoDynamicBodyError();
  if (
    typeof value.universe_id !== 'string' ||
    typeof value.xml !== 'string' ||
    !isRecord(value.body) ||
    typeof value.body.id !== 'string' ||
    !isRecord(value.observe) ||
    !Array.isArray(value.unread) ||
    !value.unread.every((word) => typeof word === 'string') ||
    !Array.isArray(value.controls)
  ) {
    throw new Error('water returned an invalid response');
  }
  for (const item of value.controls) {
    if (!isRecord(item) || typeof item.control !== 'string' || typeof item.unit !== 'string' || typeof item.value !== 'number') {
      throw new Error('water returned an invalid response');
    }
  }
  if (value.options !== undefined) {
    if (
      !Array.isArray(value.options) ||
      !value.options.every(
        (item) => isRecord(item) && typeof item.value === 'number' && typeof item.universe_id === 'string',
      )
    ) {
      throw new Error('water returned an invalid response');
    }
  }
  return value as unknown as WaterRollResult;
}

export async function runWaterRoll(input: WaterRollInput, options: WaterRollOptions): Promise<WaterRollResult> {
  const builtEntry = fileURLToPath(new URL('../scripts/water_roll.py', import.meta.url));
  const sourceEntry = fileURLToPath(new URL('../../scripts/water_roll.py', import.meta.url));
  const entry = options.entry ?? (existsSync(builtEntry) ? builtEntry : sourceEntry);
  const child = (options.spawnFn ?? spawn)(options.python ?? 'python3', [entry], {
    env: { PYTHONPATH: options.waterPath },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  return await new Promise<WaterRollResult>((resolve, reject) => {
    let settled = false;
    let output = Buffer.alloc(0);
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback();
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(new Error('water subprocess timed out')));
    }, options.timeoutMs ?? 30_000);

    child.once('error', (error) =>
      finish(() => reject(new Error('water subprocess failed to start', { cause: error }))),
    );
    child.stdout?.on('data', (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      output = Buffer.concat([output, bytes]);
      if (output.length > MAX_OUTPUT_BYTES) {
        child.kill('SIGKILL');
        finish(() => reject(new Error('water subprocess output exceeded the limit')));
      }
    });
    child.once('close', (code, signal) => {
      if (settled) return;
      if (code !== 0) {
        finish(() => reject(new Error(`water subprocess exited ${code ?? signal ?? 'without a status'}`)));
        return;
      }
      try {
        const result = parseResult(JSON.parse(output.toString('utf8')) as unknown);
        finish(() => resolve(result));
      } catch (error) {
        finish(() => reject(error));
      }
    });
    child.stdin?.once('error', (error) =>
      finish(() => reject(new Error('water subprocess input failed', { cause: error }))),
    );
    child.stdin?.end(JSON.stringify(input));
  });
}

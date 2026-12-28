import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface WaterRollInput {
  scene: string;
  rewrites: { body: string; control: string; value: number }[];
  hinge?: { control: string; values?: number[] };
  compile?: boolean;
}

export interface WaterVocabulary {
  BODY_NOUNS: string[];
  MATERIALS: string[];
  MEDIA: string[];
  BODY_OF_WATER: string[];
  PLACES: string[];
  ANCHOR_NOUNS: string[];
  ROD_NOUNS: string[];
  GROUND_NOUNS: string[];
  INCLINE_NOUNS: string[];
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

export interface WaterEnvironment {
  static_bodies: { name?: string; shape?: string; material?: string; normal?: number[] }[];
  fluids: { medium?: string; surface?: number }[];
}

export interface WaterOption {
  value: number;
  universe_id: string;
  /** Qualitative dramatic choice label (user-facing; zero SI physics). */
  label?: string;
}

export interface WaterCriticFailure {
  code: string;
  body?: string;
  joint?: string;
  value?: number;
  message: string;
  suggestion: string;
}

export interface WaterCriticVerdict {
  ok: boolean;
  score: number;
  signals: Record<string, unknown>;
  failures: WaterCriticFailure[];
}

export interface WaterRollResult {
  universe_id: string;
  xml: string;
  body: WaterBody;
  bodies?: WaterBody[];
  observe: Record<string, unknown>;
  unread: string[];
  environment?: WaterEnvironment;
  controls: WaterControl[];
  options?: WaterOption[];
  critic?: WaterCriticVerdict;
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
const MAX_CONCURRENT_WATER_RUNS = 2;
const WATER_SLOT_WAIT_MS = 60_000;
const VOCABULARY_FIELDS = [
  'BODY_NOUNS',
  'MATERIALS',
  'MEDIA',
  'BODY_OF_WATER',
  'PLACES',
  'ANCHOR_NOUNS',
  'ROD_NOUNS',
  'GROUND_NOUNS',
  'INCLINE_NOUNS',
] as const satisfies (keyof WaterVocabulary)[];

type ReleaseWaterSlot = () => void;
type WaterRequest = WaterRollInput | { vocabulary: true };
type WaterWaiter = {
  resolve: (release: ReleaseWaterSlot) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

let activeWaterRuns = 0;
const waterWaiters: WaterWaiter[] = [];
const vocabularyCache = new Map<string, Promise<WaterVocabulary>>();

function releaseWaterSlot(): void {
  const waiter = waterWaiters.shift();
  if (waiter) {
    clearTimeout(waiter.timer);
    waiter.resolve(makeWaterSlotRelease());
  } else {
    activeWaterRuns -= 1;
  }
}

function makeWaterSlotRelease(): ReleaseWaterSlot {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseWaterSlot();
  };
}

function acquireWaterSlot(): Promise<ReleaseWaterSlot> {
  if (activeWaterRuns < MAX_CONCURRENT_WATER_RUNS) {
    activeWaterRuns += 1;
    return Promise.resolve(makeWaterSlotRelease());
  }
  return new Promise((resolve, reject) => {
    const waiter: WaterWaiter = {
      resolve,
      reject,
      timer: setTimeout(() => {
        const index = waterWaiters.indexOf(waiter);
        if (index < 0) return;
        waterWaiters.splice(index, 1);
        reject(new Error('water is busy'));
      }, WATER_SLOT_WAIT_MS),
    };
    waiter.timer.unref?.();
    waterWaiters.push(waiter);
  });
}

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
  if (
    value.bodies !== undefined &&
    (!Array.isArray(value.bodies) ||
      !value.bodies.every(
        (body) =>
          isRecord(body) &&
          typeof body.id === 'string' &&
          (body.name === undefined || typeof body.name === 'string'),
      ))
  ) {
    throw new Error('water returned an invalid response');
  }
  return value as unknown as WaterRollResult;
}

function parseVocabulary(value: unknown): WaterVocabulary {
  if (
    !isRecord(value) ||
    !VOCABULARY_FIELDS.every(
      (field) =>
        Array.isArray(value[field]) &&
        value[field].every((item) => typeof item === 'string'),
    )
  ) {
    throw new Error('water returned an invalid vocabulary');
  }
  return value as unknown as WaterVocabulary;
}

async function runWaterRequest(input: WaterRequest, options: WaterRollOptions): Promise<unknown> {
  const builtEntry = fileURLToPath(new URL('../scripts/water_roll.py', import.meta.url));
  const sourceEntry = fileURLToPath(new URL('../../scripts/water_roll.py', import.meta.url));
  const entry = options.entry ?? (existsSync(builtEntry) ? builtEntry : sourceEntry);
  const release = await acquireWaterSlot();
  let child: ChildProcess;
  try {
    child = (options.spawnFn ?? spawn)(options.python ?? 'python3', [entry], {
      env: { PYTHONPATH: options.waterPath },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch (error) {
    release();
    throw new Error('water subprocess failed to start', { cause: error });
  }
  return await new Promise<unknown>((resolve, reject) => {
    let settled = false;
    let released = false;
    let timer: ReturnType<typeof setTimeout>;
    let output = Buffer.alloc(0);
    const releaseOnce = () => {
      if (released) return;
      released = true;
      release();
    };
    const finish = (callback: () => void, releaseSlot = true) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (releaseSlot) releaseOnce();
      callback();
    };
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(new Error('water subprocess timed out')), false);
    }, options.timeoutMs ?? 30_000);

    child.once('error', (error) =>
      finish(() => reject(new Error('water subprocess failed to start', { cause: error }))),
    );
    child.stdout?.on('data', (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      output = Buffer.concat([output, bytes]);
      if (output.length > MAX_OUTPUT_BYTES) {
        child.kill('SIGKILL');
        finish(() => reject(new Error('water subprocess output exceeded the limit')), false);
      }
    });
    child.once('close', (code, signal) => {
      if (settled) {
        releaseOnce();
        return;
      }
      if (code !== 0) {
        finish(() => reject(new Error(`water subprocess exited ${code ?? signal ?? 'without a status'}`)));
        return;
      }
      try {
        const result = JSON.parse(output.toString('utf8')) as unknown;
        finish(() => resolve(result));
      } catch (error) {
        finish(() => reject(error));
      }
    });
    child.stdin?.once('error', (error) => {
      child.kill('SIGKILL');
      finish(() => reject(new Error('water subprocess input failed', { cause: error })), false);
    });
    try {
      child.stdin?.end(JSON.stringify(input));
    } catch (error) {
      finish(() => reject(new Error('water subprocess input failed', { cause: error })));
    }
  });
}

export async function runWaterRoll(input: WaterRollInput, options: WaterRollOptions): Promise<WaterRollResult> {
  return parseResult(await runWaterRequest(input, options));
}

export function runWaterVocabulary(options: WaterRollOptions): Promise<WaterVocabulary> {
  const key = `${options.waterPath}\0${options.entry ?? ''}\0${options.python ?? 'python3'}`;
  let cached = vocabularyCache.get(key);
  if (!cached) {
    cached = runWaterRequest({ vocabulary: true }, options).then(parseVocabulary);
    vocabularyCache.set(key, cached);
    void cached.catch(() => {
      if (vocabularyCache.get(key) === cached) vocabularyCache.delete(key);
    });
  }
  return cached.then((vocabulary) =>
    Object.fromEntries(VOCABULARY_FIELDS.map((field) => [field, [...vocabulary[field]]])) as unknown as WaterVocabulary,
  );
}

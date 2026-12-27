import { execFileSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { incipitFor, RollStoryService } from '../src/tools/roll-story.js';
import { stagerInstructions } from '../src/tools/roll-staging.js';
import {
  NoDynamicBodyError,
  runWaterRoll,
  runWaterVocabulary,
  type WaterRollOptions,
  type WaterVocabulary,
} from '../src/tools/water-roll.js';

const waterPath = process.env.WATER_PATH ?? '/opt/disco/vendor/water';
const hasWaterCheckout = existsSync(resolve(waterPath, 'water', 'read.py'));
const waterDescribe = hasWaterCheckout ? describe : describe.skip;
const scene = 'A ball is thrown at 20 m/s at 60 degrees.';

type FakeChild = EventEmitter & {
  stdin: EventEmitter & { end: (chunk: string | Buffer) => void };
  stdout: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
};

function fakeSpawner() {
  const children: FakeChild[] = [];
  const inputs: Record<string, unknown>[] = [];
  const spawnFn = vi.fn(() => {
    const stdin = Object.assign(new EventEmitter(), {
      end: (chunk: string | Buffer) => {
        inputs.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      },
    });
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout: new EventEmitter(),
      kill: vi.fn(),
    }) as FakeChild;
    children.push(child);
    return child as unknown as ChildProcess;
  }) as unknown as NonNullable<WaterRollOptions['spawnFn']>;
  return { children, inputs, spawnFn };
}

function finishFakeChild(
  child: FakeChild,
  response: unknown = {
      universe_id: 'sha256:fake',
      xml: '<universe/>',
      body: { id: 'body' },
      observe: {},
      unread: [],
      controls: [],
    },
): void {
  child.stdout.emit('data', JSON.stringify(response));
  child.emit('close', 0, null);
}

describe('water subprocess concurrency', () => {
  it('caches Water vocabulary once per process and path', async () => {
    const fake = fakeSpawner();
    const options: WaterRollOptions = {
      waterPath: '/water/vocabulary-cache-test',
      entry: 'water_roll.py',
      spawnFn: fake.spawnFn,
    };
    const response: WaterVocabulary = {
      BODY_NOUNS: ['ball', 'block'],
      MATERIALS: ['steel'],
      MEDIA: ['air'],
      BODY_OF_WATER: ['lake'],
      PLACES: ['moon'],
      ANCHOR_NOUNS: ['wall'],
      ROD_NOUNS: ['string'],
      GROUND_NOUNS: ['floor'],
      INCLINE_NOUNS: ['ramp'],
    };
    const first = runWaterVocabulary(options);
    await vi.waitFor(() => expect(fake.children).toHaveLength(1));
    const second = runWaterVocabulary(options);
    finishFakeChild(fake.children[0]!, response);

    await expect(first).resolves.toEqual(response);
    await expect(second).resolves.toEqual(response);
    expect(fake.inputs).toEqual([{ vocabulary: true }]);
    expect(fake.spawnFn).toHaveBeenCalledTimes(1);
  });

  it('runs two processes and starts queued calls in FIFO order', async () => {
    const fake = fakeSpawner();
    const options: WaterRollOptions = { waterPath: '/water', entry: 'water_roll.py', spawnFn: fake.spawnFn };
    const runs = ['first', 'second', 'third', 'fourth'].map((value) =>
      runWaterRoll({ scene: value, rewrites: [] }, options),
    );
    await vi.waitFor(() => expect(fake.children).toHaveLength(2));
    expect(fake.inputs.map((input) => input.scene)).toEqual(['first', 'second']);

    finishFakeChild(fake.children[1]!);
    await vi.waitFor(() => expect(fake.children).toHaveLength(3));
    expect(fake.inputs.map((input) => input.scene)).toEqual(['first', 'second', 'third']);
    finishFakeChild(fake.children[0]!);
    await vi.waitFor(() => expect(fake.children).toHaveLength(4));
    expect(fake.inputs.map((input) => input.scene)).toEqual(['first', 'second', 'third', 'fourth']);
    finishFakeChild(fake.children[2]!);
    finishFakeChild(fake.children[3]!);
    await Promise.all(runs);
  });

  it('rejects a queued call after 60 seconds', async () => {
    vi.useFakeTimers();
    const fake = fakeSpawner();
    const options: WaterRollOptions = {
      waterPath: '/water',
      entry: 'water_roll.py',
      timeoutMs: 120_000,
      spawnFn: fake.spawnFn,
    };
    try {
      const first = runWaterRoll({ scene: 'first', rewrites: [] }, options);
      const second = runWaterRoll({ scene: 'second', rewrites: [] }, options);
      const third = runWaterRoll({ scene: 'third', rewrites: [] }, options);
      await vi.waitFor(() => expect(fake.children).toHaveLength(2));
      const rejected = expect(third).rejects.toThrow('water is busy');
      await vi.advanceTimersByTimeAsync(60_000);
      await rejected;
      finishFakeChild(fake.children[0]!);
      finishFakeChild(fake.children[1]!);
      await Promise.all([first, second]);
    } finally {
      vi.useRealTimers();
    }
  });
});

waterDescribe('water roll subprocess', () => {
  it('returns the sorted lists from Water lexicon', async () => {
    const fields = [
      'BODY_NOUNS',
      'MATERIALS',
      'MEDIA',
      'BODY_OF_WATER',
      'PLACES',
      'ANCHOR_NOUNS',
      'ROD_NOUNS',
      'GROUND_NOUNS',
      'INCLINE_NOUNS',
    ];
    const expected = JSON.parse(
      execFileSync(
        'python3',
        [
          '-c',
          `import json; from water import lexicon; fields = ${JSON.stringify(fields)}; print(json.dumps({field: sorted(getattr(lexicon, field)) for field in fields}))`,
        ],
        { env: { PATH: process.env.PATH ?? '', PYTHONPATH: waterPath } },
      ).toString('utf8'),
    ) as WaterVocabulary;

    const vocabulary = await runWaterVocabulary({ waterPath });
    expect(vocabulary).toEqual(expected);
    const prompt = stagerInstructions(vocabulary);
    for (const words of Object.values(vocabulary)) expect(prompt).toContain(words.join(', '));
    expect(prompt).not.toContain('{BODY_NOUNS}');
  });

  it('matches the pinned ball universe and produces four distinct angle outcomes', async () => {
    const result = await runWaterRoll({ scene, rewrites: [], hinge: { control: 'angle' } }, { waterPath });

    expect(result.universe_id).toBe('sha256:44cd15198919b17da963b6aa3c0d77e5594f370343d944b5df31ce7972d0c071');
    expect(result.options).toHaveLength(4);
    expect(new Set(result.options?.map((option) => option.universe_id)).size).toBe(4);
  });

  it('offers four distinct nonzero speed options for a zero-speed drop', async () => {
    const roll = new RollStoryService({
      water: (input) => runWaterRoll(input, { waterPath }),
      narrate: async () => 'You read the drop.',
    });
    const started = await roll.start(
      'reader',
      'A 2 kg steel ball is dropped from 10 m onto a wooden floor.',
    );
    expect(started.status).toBe('started');
    if (started.status !== 'started') return;
    const speeds = started.beat.options.map((option) => option.value);
    expect(started.beat.control).toBe('speed');
    expect(speeds).toEqual([2, 5, 10, 20]);
    expect(new Set(speeds).size).toBe(4);
    expect(speeds.every((speed) => speed !== 0)).toBe(true);
  });

  it('uses Water air and ramp observations for the setting', async () => {
    const air = await runWaterRoll({ scene: 'A light ball floats in air.', rewrites: [] }, { waterPath });
    expect(air.environment?.fluids).toContainEqual({ medium: 'air' });
    expect(incipitFor(air).split('\n')[0]).toBe('EXT. AIR DEPTHS — DAY');

    const ramp = await runWaterRoll(
      { scene: 'A ball is dropped from 5 m above a 30 degree ramp.', rewrites: [] },
      { waterPath },
    );
    const incline = ramp.environment?.static_bodies.find((body) => body.name === 'incline');
    expect(incline?.normal).not.toEqual([0, 0, 1]);
    expect(incipitFor(ramp).split('\n')[0]).toBe(`EXT. ${incline?.material?.toUpperCase()} RAMP — DAY`);
  });

  it('renders the known scene as the golden Fountain screenplay', async () => {
    const result = await runWaterRoll({ scene, rewrites: [], hinge: { control: 'angle' } }, { waterPath });
    const screenplay = `${incipitFor(result, {
      control: 'angle',
      unit: 'degrees',
      options: result.options ?? [],
    })}\n`;
    const golden = readFileSync(new URL('./roll-hollywood.fountain', import.meta.url), 'utf8');
    expect(screenplay).toBe(golden);
  });

  it('keeps distinct absolute outcomes for a zero-speed hinge', async () => {
    const initial = await runWaterRoll({ scene, rewrites: [] }, { waterPath });
    const result = await runWaterRoll(
      {
        scene,
        rewrites: [{ body: initial.body.id, control: 'speed', value: 0 }],
        hinge: { control: 'speed' },
      },
      { waterPath },
    );

    expect(result.options).toHaveLength(4);
    expect(result.options?.map((option) => option.value)).toEqual([2, 5, 10, 20]);
    expect(new Set(result.options?.map((option) => option.universe_id)).size).toBe(4);
  });

  it('distinguishes a scene with no moving body for image-only fallback', async () => {
    await expect(runWaterRoll({ scene: 'A stone wall stands in a field.', rewrites: [] }, { waterPath })).rejects.toBeInstanceOf(
      NoDynamicBodyError,
    );
  });
});

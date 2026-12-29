import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  compilePins,
  evaluateGate,
  hasseReduction,
  hasseReductionPoset,
  isProtectedSteeringPath,
  type GatePolicy,
  type LatticeValue,
  type Pin,
} from '../src/lattice/core.js';
import { hasseReduceMemoryRelations, toMemoryLatticeValue } from '../src/memory/dah.js';
import { tasteLoss } from '../src/taste/loss.js';
import { lowerRepository } from '../src/lattice/lower.js';
import { runCegarLoop } from '../src/rsi/cegar.js';
import { TasteService } from '../src/taste/index.js';
import { toMask } from '../src/taste/lattice.js';
import { TasteShadow } from '../src/taste/shadow.js';

describe('evaluateGate', () => {
  const input: LatticeValue<number> = { value: 2, support: 3, completeness: 'complete', provenance: ['fixture'] };
  const policy: GatePolicy = { mode: 'live', minSupport: 3, maxLoss: 0.1, requireComplete: true };

  it.each([
    ['off', false, 'off'],
    ['shadow', false, 'shadow_only'],
    ['probe', true, 'ok'],
    ['live', true, 'ok'],
  ] as const)('evaluates %s mode for eligible evidence', (mode, allowed, reason) => {
    expect(evaluateGate(input, { ...policy, mode })).toEqual({
      mode, allowed, reason, support: 3, completeness: 'complete',
    });
  });

  it('allows optional completeness, and otherwise rejects incomplete or insufficient evidence in shadow too', () => {
    const shadow = { ...policy, mode: 'shadow' as const };
    for (const completeness of ['truncated', 'unknown'] as const) {
      expect(evaluateGate({ ...input, completeness, support: 0 }, shadow)).toMatchObject({
        allowed: false, completeness, reason: 'incomplete',
      });
    }
    expect(evaluateGate({ ...input, completeness: 'unknown' }, { ...policy, requireComplete: false }).allowed).toBe(true);
    expect(evaluateGate({ ...input, support: 0 }, shadow)).toMatchObject({ reason: 'insufficient_support' });
  });

  it('rejects loss at the threshold and gives human pins precedence over evidence checks', () => {
    const pin: Pin<number> = { id: 'min-options', source: 'human', description: 'Keep at least four', check: (v) => v >= 4 };
    expect(evaluateGate(input, policy, { loss: 0.09 })).toMatchObject({ allowed: true, loss: 0.09 });
    expect(evaluateGate(input, policy, { loss: 0.1 })).toMatchObject({ allowed: false, reason: 'loss_threshold', loss: 0.1 });
    expect(evaluateGate({ ...input, value: 4 }, policy, { pins: [pin] }).allowed).toBe(true);
    expect(evaluateGate({ ...input, support: 0 }, policy, { pins: [pin] })).toMatchObject({
      allowed: false, reason: 'pin_violation:min-options',
    });
    expect(evaluateGate(input, policy, { pins: [{ ...pin, check: () => { throw new Error('unavailable'); } }] }))
      .toMatchObject({ allowed: false, reason: 'pin_violation:min-options' });
  });
});

describe('Taste evidence', () => {
  it('backfills labelled sets without relabelling or including them in their own history', async () => {
    const taste = new TasteService({ dbPath: ':memory:' });
    try {
      const set = taste.open({
        medium: 'image', request: 'warm', requesterId: '9', guildId: 'g', persist: true, model: 'm',
        options: [{ label: 'Warm', prompt: 'warm' }, { label: 'Cool', prompt: 'cool' }],
      });
      const warm = toMask(['palette:warm']);
      taste.saveLabels(set.id, warm, [warm, toMask(['palette:cool'])]);
      expect(taste.pendingDecisions(10)).toEqual([set.id]);
      expect(taste.history(set.id).reads).toEqual([]);
      const label = vi.fn(async () => []);
      const log = vi.fn();
      const shadow = new TasteShadow(taste, label, log, () => 0);
      shadow.start();
      await shadow.idle();
      expect(label).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith('taste shadow', expect.objectContaining({
        loss: 0, query: 0, judged: 0, options: 4, probe: false,
      }));
      expect(taste.pendingDecisions(10)).toEqual([]);
      expect(taste.count('image')).toBe(4);
    } finally {
      taste.close();
    }
  });
});

it('does not mistake CEGAR convergence on a truncated checkout for complete evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'disco-gate-cegar-'));
  try {
    await writeFile(join(dir, 'a.ts'), 'export const a = 1;');
    await writeFile(join(dir, 'b.ts'), 'export const b = 2;');
    const module = await lowerRepository(dir, { maxFiles: 1 });
    const result = await runCegarLoop({ module });
    expect(result.status).toBe('converged');
    expect(result.analysis.fixpointConverged).toBe(true);
    expect(module.stats.truncated).toBe(true);
    const decision = evaluateGate(
      { value: result, support: module.stats.files, completeness: 'truncated', provenance: [result.traceRoot] },
      { mode: 'live', minSupport: 1, maxLoss: Infinity, requireComplete: true },
      { loss: result.loss.loss },
    );
    expect(decision).toMatchObject({ allowed: false, reason: 'incomplete' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('computes Hasse reduction (transitive reduction) of a finite DAG and poset', () => {
  const diamond = hasseReduction(
    ['bot', 'a', 'b', 'top'],
    [
      ['bot', 'a'],
      ['bot', 'b'],
      ['a', 'top'],
      ['b', 'top'],
      ['bot', 'top'],
    ],
  );
  expect(diamond.removed).toBe(1);
  expect(diamond.edges).toEqual([
    ['bot', 'a'],
    ['bot', 'b'],
    ['a', 'top'],
    ['b', 'top'],
  ]);

  // Bitmask subset poset: 0b00 < 0b01, 0b10 < 0b11
  const masks = [0b00, 0b01, 0b10, 0b11];
  const poset = hasseReductionPoset(masks, (x, y) => (x & y) === x);
  expect(poset.removed).toBe(1);
  expect(poset.edges).toEqual([
    [0, 1],
    [0, 2],
    [1, 3],
    [2, 3],
  ]);

  expect(() => hasseReduction(['a', 'b'], [['a', 'b'], ['b', 'a']])).toThrow(/cycle/i);
});

it('scores partially overlapping taste masks via Jaccard similarity while skipping disjoint masks', () => {
  const warmPortrait = toMask(['palette:warm', 'subject:portrait']);
  const warmLandscape = toMask(['palette:warm', 'subject:landscape']);
  const coolNight = toMask(['palette:cool', 'mood:dark']);
  const active = warmPortrait | warmLandscape | coolNight;
  const now = 1_000_000;
  const res = tasteLoss(
    warmPortrait,
    [
      { at: now, node: warmLandscape, options: [warmLandscape, coolNight], picks: [0] },
      { at: now, node: coolNight, options: [coolNight, warmLandscape], picks: [0] },
    ],
    { now, active },
  );
  expect(res.judged).toBe(1);
  expect(res.query).toBeGreaterThan(0);
});

it('compiles serialized human pins and protects steering paths', () => {
  const [pin] = compilePins([
    { id: 'no-rm', source: 'human', description: 'Forbid rm', forbidTool: 'shell', forbidSubstring: 'rm -rf' },
  ]);
  expect(pin!.check({ tool: 'shell', args: { cmd: 'ls' } })).toBe(false);
  expect(pin!.check({ tool: 'read', args: { path: 'src/a.ts' } })).toBe(true);
  expect(isProtectedSteeringPath('fleet.json')).toBe(true);
  expect(isProtectedSteeringPath('src/lattice/core.ts')).toBe(true);
  expect(isProtectedSteeringPath('src/tools/improve.ts')).toBe(false);
});

it('Hasse-reduces memory DAH relation edges and wraps memories in LatticeValue', () => {
  const mk = (vid: string, peers: string[]) =>
    ({
      vid,
      relations: peers.map((peerVid) => ({ label: 'extends', direction: 'out', peerVid })),
    }) as unknown as Parameters<typeof hasseReduceMemoryRelations>[0][number];
  const memories = [mk('m1', ['m2', 'm3']), mk('m2', ['m3']), mk('m3', [])];
  const reduced = hasseReduceMemoryRelations(memories);
  expect(reduced.removed).toBe(1);
  expect(reduced.edges).toEqual([
    ['m1', 'm2'],
    ['m2', 'm3'],
  ]);
  const val = toMemoryLatticeValue(memories, 'deadbeef');
  expect(val).toMatchObject({ support: 3, completeness: 'complete' });
  expect(val.provenance[0]).toBe('deadbeef');
});

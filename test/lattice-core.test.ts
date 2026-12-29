import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  evaluateGate,
  hasseReduction,
  hasseReductionPoset,
  type GatePolicy,
  type LatticeValue,
  type Pin,
} from '../src/lattice/core.js';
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

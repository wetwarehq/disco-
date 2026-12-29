import { describe, expect, it, vi } from 'vitest';
import { createLabeller, type Labeller } from '../src/taste/alpha.js';
import { TasteService, type NewOptionSet } from '../src/taste/index.js';
import {
  dropContradictions,
  FULL_MASK,
  isContradiction,
  leq,
  TasteLattice,
  toAttributes,
  toMask,
  type Implication,
} from '../src/taste/lattice.js';
import { tasteLoss, type TasteRead } from '../src/taste/loss.js';
import { gate, TasteShadow } from '../src/taste/shadow.js';

function prng(seed: number): () => number {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}
const sparse = (random: () => number) => Math.floor(random() * 65536) & Math.floor(random() * 65536);

function bruteCovers(nodes: number[]): string[] {
  const below = (a: number, b: number) => a !== b && leq(a, b);
  return nodes
    .flatMap((a) => nodes.filter((b) => below(a, b) && !nodes.some((c) => below(a, c) && below(c, b))).map((b) => `${a}<${b}`))
    .sort();
}

describe('TasteLattice', () => {
  it('keeps exactly the covering edges, whatever the insertion order', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const random = prng(seed);
      const implications: Implication[] = seed % 2 ? [] : [{ premise: 0b1, conclusion: 0b100 }];
      const lattice = new TasteLattice(FULL_MASK, implications);
      for (let i = 0; i < 40; i++) lattice.insert(sparse(random));
      expect(lattice.covers().map(([a, b]) => `${a}<${b}`).sort()).toEqual(bruteCovers(lattice.nodes()));
    }
  });

  it('refuses contradictions, including ones an implication causes', () => {
    const warm = toMask(['palette:warm']);
    const cool = toMask(['palette:cool']);
    const dark = toMask(['light:dark']);
    const lattice = new TasteLattice(FULL_MASK, [{ premise: dark, conclusion: cool }]);
    expect(lattice.insert(warm | cool)).toBeNull();
    expect(lattice.insert(warm | dark)).toBeNull();
    expect(lattice.insert(dark)).toBe(dark | cool);
    expect(dropContradictions(warm | cool | dark)).toBe(dark);
    expect(isContradiction(warm | dark)).toBe(false);
  });

  it('projects a finer lattice onto a coarser one monotonically', () => {
    const random = prng(7);
    const coarse = new TasteLattice(0b1111, [{ premise: 0b1, conclusion: 0b100 }]);
    for (let i = 0; i < 2000; i++) {
      const a = sparse(random);
      const b = a | sparse(random);
      expect(leq(coarse.project(a), coarse.project(b))).toBe(true);
      expect(coarse.project(coarse.project(a))).toBe(coarse.project(a));
    }
  });
});

describe('tasteLoss', () => {
  const warm = toMask(['palette:warm']);
  const cool = toMask(['palette:cool']);
  const score = (node: number, reads: TasteRead[], active = FULL_MASK) => tasteLoss(node, reads, { now: 0, active });

  it('is highest with no picks and falls once a pick is explained', () => {
    const unjudged: TasteRead = { at: 0, node: warm, options: [warm, cool], picks: [] };
    expect(score(warm, [unjudged])).toMatchObject({ loss: 1, judged: 0 });
    expect(score(warm, [{ ...unjudged, picks: [0] }]).loss).toBe(0);
    expect(score(warm, [{ ...unjudged, picks: [null] }])).toMatchObject({ miss: 1, merge: 1 });
  });

  it('counts every critic’s pick on one set', () => {
    const read: TasteRead = { at: 0, node: warm, options: [warm, cool], picks: [0, null] };
    expect(score(warm, [read])).toMatchObject({ miss: 0.5, merge: 0, judged: 2 });
  });

  it('counts pairs the active attributes cannot tell apart, one choice per set', () => {
    const read: TasteRead = { at: 0, node: 0, options: [warm, cool, warm, cool], picks: [0] };
    expect(score(0, [read]).merge).toBeCloseTo(1 / 3);
    expect(score(0, [read], toMask(['light:dark'])).merge).toBe(1);
  });

  it('weights by decayed query share inside the node', () => {
    const month = 30 * 24 * 60 * 60_000;
    const reads: TasteRead[] = [
      { at: 0, node: warm, options: [], picks: [] },
      { at: -month, node: cool, options: [], picks: [] },
    ];
    expect(score(warm, reads).query).toBeCloseTo(2 / 3);
    expect(score(0, reads).query).toBe(1);
  });

  it('gates on the threshold and probes some low-loss requests', () => {
    expect(gate(0.2, { threshold: 0.1, probeRate: 0 })).toEqual({ options: 4, probe: false });
    expect(gate(0.05, { threshold: 0.1, probeRate: 0.1, random: () => 0.5 })).toEqual({ options: 2, probe: false });
    expect(gate(0.05, { threshold: 0.1, probeRate: 0.1, random: () => 0.05 })).toEqual({ options: 4, probe: true });
  });
});

describe('createLabeller', () => {
  const reply = (content: string) =>
    vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json({ choices: [{ message: { content } }] }));

  it('ignores unknown attributes and refuses a mismatched reply', async () => {
    const good = createLabeller({
      apiKey: 'k',
      model: 'openrouter/m',
      fetchFn: reply('```json\n{"labels":[["light:dark","evil"],[]]}\n```'),
    });
    expect((await good(['a', 'b'])).map(toAttributes)).toEqual([['light:dark'], []]);
    const bad = createLabeller({ apiKey: 'k', model: 'm', fetchFn: reply('{"labels":[[]]}') });
    await expect(bad(['a', 'b'])).rejects.toThrow('wrong number');
  });
});

describe('TasteShadow', () => {
  const warm = toMask(['palette:warm']);
  const cool = toMask(['palette:cool']);
  const newSet = (extra: Partial<NewOptionSet> = {}): NewOptionSet => ({
    medium: 'image',
    request: 'warm',
    requesterId: '9',
    guildId: 'g',
    persist: true,
    model: 'm',
    options: ['warm', 'cool'].map((label) => ({ label, prompt: label })),
    ...extra,
  });
  const words: Labeller = async (texts) =>
    texts.map((text) => (text.includes('warm') ? warm : 0) | (text.includes('cool') ? cool : 0));

  function setup(label: Labeller = words) {
    let now = 1;
    const taste = new TasteService({ dbPath: ':memory:', config: { critics: ['9'] }, now: () => now++ });
    const lines: Record<string, unknown>[] = [];
    const shadow = new TasteShadow(taste, label, (msg, extra) => lines.push({ msg, ...extra }), () => 0.5);
    return { taste, shadow, lines };
  }

  it('would make 4 options at first and 2 once a critic’s pick explains the taste', async () => {
    const { taste, shadow, lines } = setup();
    shadow.start();
    const first = taste.open(newSet());
    await shadow.idle();
    taste.pick(first.id, '9', 1);
    taste.open(newSet());
    taste.open(newSet({ guildId: 'other' }));
    await shadow.idle();
    expect(lines.map(({ options, loss, judged }) => [options, loss, judged])).toEqual([
      [4, 0, 0],
      [2, 0, 1],
      [4, 0, 0],
    ]);
  });

  it('labels sets stored before it started, using only the picks known at the time', async () => {
    const { taste, shadow, lines } = setup();
    const first = taste.open(newSet());
    taste.open(newSet());
    taste.pick(first.id, '9', 1);
    shadow.start();
    await shadow.idle();
    expect(lines.map(({ judged }) => judged)).toEqual([0, 0]);
    expect(taste.pendingDecisions(10)).toEqual([]);
  });

  it('skips memory-only sets, reports contradictions and survives a labeller failure', async () => {
    const label = vi.fn(words);
    const { taste, shadow, lines } = setup(label);
    shadow.start();
    taste.open(newSet({ persist: false }));
    await shadow.idle();
    expect(label).not.toHaveBeenCalled();
    label.mockRejectedValueOnce(new Error('offline'));
    taste.open(newSet());
    taste.open(newSet({ request: 'warm and cool' }));
    await shadow.idle();
    expect(lines).toMatchObject([
      { msg: 'taste shadow failed', error: 'offline' },
      { msg: 'taste shadow', contradiction: ['palette:warm', 'palette:cool'] },
    ]);
  });
});

import { describe, expect, it } from 'vitest';
import { AnchorElementLattice } from '../src/references/lattice.js';
import type { ReferenceAsset } from '../src/references/ingest.js';

function asset(overrides: Partial<ReferenceAsset> = {}): ReferenceAsset {
  return {
    id: '0123456789abcdef',
    kind: 'image',
    role: 'object',
    name: 'blue-chair.png',
    dataUrl: 'data:image/png;base64,Y2hhaXI=',
    contentType: 'image/png',
    weight: 1,
    ...overrides,
  };
}

describe('AnchorElementLattice', () => {
  it('builds a deterministic DAH root and changes it when an anchor role changes', async () => {
    const first = await AnchorElementLattice.build([asset()]);
    const repeated = await AnchorElementLattice.build([asset()]);
    const changedRole = await AnchorElementLattice.build([asset({ role: 'character' })]);
    expect(first.root()).toBe(repeated.root());
    expect(first.root()).not.toBe(changedRole.root());
  });

  it('selects primary images by role priority and then weight', async () => {
    const lattice = await AnchorElementLattice.build([
      asset({ id: 'a', role: 'style', name: 'style.png' }),
      asset({ id: 'b', role: 'object', name: 'object-low.png', weight: 0.2 }),
      asset({ id: 'c', role: 'character', name: 'character.png', weight: 0.1 }),
      asset({ id: 'd', role: 'object', name: 'object-high.png', weight: 0.9 }),
    ]);
    expect(lattice.primaryImage()?.name).toBe('character.png');
    expect(lattice.imageAssets(2).map((reference) => reference.name)).toEqual(['character.png', 'object-high.png']);
  });

  it('bounds prose cues and removes digits and units', async () => {
    const lattice = await AnchorElementLattice.build([
      asset({ name: 'hero_42.png', role: 'character' }),
      asset({
        id: 'second',
        kind: 'text',
        role: 'environment',
        name: 'scene.txt',
        text: 'A 24mm lens frames the harbor at 30 fps.',
      }),
    ]);
    const cues = lattice.cues(240);
    expect(cues.length).toBeLessThanOrEqual(240);
    expect(cues).not.toMatch(/\d/);
    expect(cues).not.toMatch(/\b(?:mm|fps)\b/i);
  });

  it('emits Midjourney flags only for HTTPS image URLs', async () => {
    const lattice = await AnchorElementLattice.build([
      asset({ id: 'character', role: 'character', url: 'https://cdn.example/hero.png', dataUrl: undefined }),
      asset({ id: 'setting', role: 'environment', url: 'http://cdn.example/room.png', dataUrl: undefined }),
      asset({ id: 'look', role: 'style', url: 'https://cdn.example/look.png', dataUrl: undefined }),
    ]);
    expect(lattice.midjourneyFlags()).toBe('--cref https://cdn.example/hero.png --sref https://cdn.example/look.png');
  });
});

import { describe, expect, it } from 'vitest';
import {
  SCENE_DIRECTOR_SCHEMA,
  STAGING_DIRECTOR_SCHEMA,
  deriveDirectorSeed,
  formatDirectorEmbedSummary,
  formatDirectorMidjourneyParams,
  formatDirectorPromptCue,
  initFallbackDirector,
  initSceneDirector,
  initStagingDirector,
  mapCategorical,
  mapQuantitative,
} from '../src/tools/roll-director.js';

describe('roll-director', () => {
  it('maps quantitative axes across linear, log, and integer scales', () => {
    expect(
      mapQuantitative({ kind: 'quantitative', name: 'x', min: 10, max: 20, scale: 'linear', precision: 1 }, 0.5),
    ).toBe(15);
    expect(
      mapQuantitative({ kind: 'quantitative', name: 'm', min: 0.25, max: 4, scale: 'log', precision: 2 }, 0.5),
    ).toBe(1);
    expect(
      mapQuantitative({ kind: 'quantitative', name: 'k', min: 1, max: 4, scale: 'integer' }, 0),
    ).toBe(1);
    expect(
      mapQuantitative({ kind: 'quantitative', name: 'k', min: 1, max: 4, scale: 'integer' }, 0.999999),
    ).toBe(4);
  });

  it('maps uniform and weighted categorical axes', () => {
    const uniform = { kind: 'categorical' as const, name: 'time', categories: ['DAWN', 'DAY', 'DUSK', 'NIGHT'] };
    expect(mapCategorical(uniform, 0)).toBe('DAWN');
    expect(mapCategorical(uniform, 0.26)).toBe('DAY');
    expect(mapCategorical(uniform, 0.51)).toBe('DUSK');
    expect(mapCategorical(uniform, 0.999)).toBe('NIGHT');

    const weighted = { kind: 'categorical' as const, name: 'w', categories: ['rare', 'common'], weights: [1, 9] };
    expect(mapCategorical(weighted, 0.05)).toBe('rare');
    expect(mapCategorical(weighted, 0.2)).toBe('common');
  });

  it('stratifies 4 staging slots across archetypes, times, and INT/EXT for every seed', () => {
    for (let i = 0; i < 100; i += 1) {
      const seed = deriveDirectorSeed(`session-${i}`, `concept-${i}`);
      const staging = initStagingDirector({ seed, count: 4 });
      expect(staging.schema).toBe(STAGING_DIRECTOR_SCHEMA.name);
      expect(staging.slots).toHaveLength(4);

      const archetypes = new Set(staging.slots.map((s) => s.categorical.archetype));
      const times = new Set(staging.slots.map((s) => s.categorical.time));
      const interiors = staging.slots.filter((s) => s.categorical.interior === 'INT').length;
      expect(archetypes.size).toBe(4);
      expect(times.size).toBe(4);
      expect(interiors).toBe(2);
    }
  });

  it('advances non-overlapping Sobol indices across scenes and replays identically', () => {
    const seed = deriveDirectorSeed('session-replay', 'A ball moves.');
    const scene0a = initSceneDirector({ seed, sceneIndex: 0, shotCount: 3 });
    const scene0b = initSceneDirector({ seed, sceneIndex: 0, shotCount: 3 });
    const scene1 = initSceneDirector({ seed, sceneIndex: 1, shotCount: 3 });

    expect(scene0a).toEqual(scene0b);
    expect(scene0a.schema).toBe(SCENE_DIRECTOR_SCHEMA.name);
    expect(scene0a.shots).toHaveLength(3);
    expect(scene1.sobolStartIndex).toBeGreaterThan(scene0a.sobolStartIndex);
    expect(scene1.scene.point).not.toEqual(scene0a.scene.point);

    const cueImage = formatDirectorPromptCue(scene0a.shots[0]!, 'image');
    expect(cueImage).toContain('mm lens');
    const cueVideo = formatDirectorPromptCue(scene0a.shots[0]!, 'video');
    expect(cueVideo).toContain('mm lens');
    expect(formatDirectorMidjourneyParams(scene0a.shots[0]!)).toMatch(/^--s \d+ --c \d+$/);
    expect(formatDirectorEmbedSummary(scene0a)).toContain(`sobol#${scene0a.scene.index}`);
  });

  it('produces stratified fallback director samples', () => {
    const fallback = initFallbackDirector({ seed: deriveDirectorSeed('fb', 'koi umbrella'), count: 4 });
    expect(fallback.samples).toHaveLength(4);
    expect(new Set(fallback.samples.map((s) => s.index)).size).toBe(4);
  });
});

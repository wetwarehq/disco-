import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NoDynamicBodyError, runWaterRoll } from '../src/tools/water-roll.js';

const waterPath = process.env.WATER_PATH ?? '/opt/disco/vendor/water';
const hasWaterCheckout = existsSync(resolve(waterPath, 'water', 'read.py'));
const waterDescribe = hasWaterCheckout ? describe : describe.skip;
const scene = 'A ball is thrown at 20 m/s at 60 degrees.';

waterDescribe('water roll subprocess', () => {
  it('matches the pinned ball universe and produces four distinct angle outcomes', async () => {
    const result = await runWaterRoll({ scene, rewrites: [], hinge: { control: 'angle' } }, { waterPath });

    expect(result.universe_id).toBe('sha256:44cd15198919b17da963b6aa3c0d77e5594f370343d944b5df31ce7972d0c071');
    expect(result.options).toHaveLength(4);
    expect(new Set(result.options?.map((option) => option.universe_id)).size).toBe(4);
  });

  it('keeps equal outcomes when a control has no effect', async () => {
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
    expect(new Set(result.options?.map((option) => option.universe_id)).size).toBe(1);
  });

  it('distinguishes a scene with no moving body for image-only fallback', async () => {
    await expect(runWaterRoll({ scene: 'A stone wall stands in a field.', rewrites: [] }, { waterPath })).rejects.toBeInstanceOf(
      NoDynamicBodyError,
    );
  });
});

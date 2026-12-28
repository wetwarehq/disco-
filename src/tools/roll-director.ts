import { SobolSequence, deriveSobolSeed } from './sobol.js';
import type { RollMedium } from './roll.js';

export type QuantitativeScale = 'linear' | 'log' | 'integer';

export interface QuantitativeAxis {
  kind: 'quantitative';
  name: string;
  min: number;
  max: number;
  scale?: QuantitativeScale;
  precision?: number;
  unit?: string;
  latent?: boolean;
}

export interface CategoricalAxis {
  kind: 'categorical';
  name: string;
  categories: readonly string[];
  weights?: readonly number[];
}

export type DirectorAxis = QuantitativeAxis | CategoricalAxis;

export interface DirectorSchema {
  name: string;
  axes: readonly DirectorAxis[];
}

export interface DirectorSample {
  index: number;
  point: readonly number[];
  quantitative: Record<string, number>;
  categorical: Record<string, string>;
}

export interface DirectorInit {
  schema: string;
  seed: string;
  scrambled: boolean;
  sceneIndex: number;
  sobolStartIndex: number;
  scene: DirectorSample;
  shots: readonly DirectorSample[];
}

export interface StagingDirectorInit {
  schema: string;
  seed: string;
  scrambled: boolean;
  slots: readonly DirectorSample[];
}

export const STAGING_DIRECTOR_SCHEMA: DirectorSchema = {
  name: 'tulip.staging.v1',
  axes: [
    {
      kind: 'categorical',
      name: 'archetype',
      categories: ['drop', 'throw', 'collision', 'pendulum', 'ramp', 'slide', 'spring', 'fluid-fall'],
    },
    {
      kind: 'categorical',
      name: 'time',
      categories: ['DAY', 'NIGHT', 'DAWN', 'DUSK'],
    },
    {
      kind: 'categorical',
      name: 'interior',
      categories: ['EXT', 'INT'],
    },
    {
      kind: 'quantitative',
      name: 'mass_scale',
      min: 0.25,
      max: 4.0,
      scale: 'log',
      precision: 2,
      latent: true,
    },
    {
      kind: 'quantitative',
      name: 'energy_scale',
      min: 0.4,
      max: 2.5,
      scale: 'log',
      precision: 2,
      latent: true,
    },
  ],
};

export const SCENE_DIRECTOR_SCHEMA: DirectorSchema = {
  name: 'tulip.scene.v1',
  axes: [
    {
      kind: 'categorical',
      name: 'framing',
      categories: [
        'extreme close-up',
        'close-up',
        'medium close-up',
        'medium shot',
        'wide shot',
        'extreme wide shot',
        'overhead',
        'low-angle',
      ],
    },
    {
      kind: 'categorical',
      name: 'camera_motion',
      categories: [
        'static tripod',
        'slow dolly-in',
        'lateral tracking',
        'crane rise',
        'handheld drift',
        'arc orbit',
        'steadicam push',
        'locked-off wide',
      ],
    },
    {
      kind: 'categorical',
      name: 'lighting',
      categories: [
        'chiaroscuro',
        'golden-hour',
        'overcast diffused',
        'neon wet reflections',
        'practical tungsten',
        'moonlit silver',
        'hard noon sun',
        'twilight sodium',
      ],
    },
    {
      kind: 'categorical',
      name: 'lens_stock',
      categories: [
        '35mm anamorphic',
        '16mm grain',
        '65mm clean',
        'telephoto compressed',
        'vintage spherical',
        'split diopter',
        'anamorphic flare',
        'large-format prime',
      ],
    },
    {
      kind: 'quantitative',
      name: 'focal_mm',
      min: 18,
      max: 135,
      scale: 'log',
      precision: 0,
      unit: 'mm',
    },
    {
      kind: 'quantitative',
      name: 'camera_pitch_deg',
      min: -35,
      max: 55,
      scale: 'integer',
      unit: 'deg',
    },
    {
      kind: 'quantitative',
      name: 'contrast',
      min: 0.2,
      max: 1.0,
      scale: 'linear',
      precision: 2,
    },
    {
      kind: 'quantitative',
      name: 'color_temp_k',
      min: 2700,
      max: 9000,
      scale: 'integer',
      unit: 'K',
    },
    {
      kind: 'quantitative',
      name: 'stylize',
      min: 50,
      max: 650,
      scale: 'integer',
    },
    {
      kind: 'quantitative',
      name: 'chaos',
      min: 0,
      max: 30,
      scale: 'integer',
    },
  ],
};

export const FALLBACK_ROLL_DIRECTOR_SCHEMA: DirectorSchema = {
  name: 'tulip.fallback.v1',
  axes: [
    {
      kind: 'categorical',
      name: 'framing',
      categories: [
        'close-up',
        'medium shot',
        'wide shot',
        'low-angle',
        'overhead',
        'dutch tilt',
        'silhouette',
        'panoramic',
      ],
    },
    {
      kind: 'categorical',
      name: 'lighting',
      categories: [
        'chiaroscuro',
        'golden-hour',
        'overcast diffused',
        'neon rain',
        'practical tungsten',
        'moonlit',
        'rim-lit',
        'volumetric haze',
      ],
    },
    {
      kind: 'categorical',
      name: 'camera_motion',
      categories: [
        'slow dolly',
        'tracking pan',
        'crane glide',
        'handheld',
        'orbital sweep',
        'static composition',
        'push-in',
        'pull-back',
      ],
    },
    {
      kind: 'quantitative',
      name: 'focal_mm',
      min: 24,
      max: 135,
      scale: 'log',
      precision: 0,
      unit: 'mm',
    },
    {
      kind: 'quantitative',
      name: 'stylize',
      min: 75,
      max: 600,
      scale: 'integer',
    },
    {
      kind: 'quantitative',
      name: 'chaos',
      min: 0,
      max: 25,
      scale: 'integer',
    },
  ],
};

function clampUnit(u: number): number {
  if (!Number.isFinite(u) || u <= 0) return 0;
  if (u >= 1) return 1 - Number.EPSILON;
  return u;
}

function roundTo(value: number, precision: number): number {
  if (precision <= 0) return Math.round(value);
  const factor = 10 ** precision;
  return Math.round(value * factor) / factor;
}

export function mapQuantitative(axis: QuantitativeAxis, rawU: number): number {
  const u = clampUnit(rawU);
  const scale = axis.scale ?? 'linear';
  if (scale === 'integer') {
    const lo = Math.ceil(axis.min);
    const hi = Math.floor(axis.max);
    if (hi <= lo) return lo;
    return Math.min(hi, lo + Math.floor(u * (hi - lo + 1)));
  }
  let value: number;
  if (scale === 'log') {
    if (axis.min <= 0 || axis.max <= 0) {
      throw new RangeError(`Log quantitative axis "${axis.name}" requires positive bounds`);
    }
    value = axis.min * (axis.max / axis.min) ** u;
  } else {
    value = axis.min + u * (axis.max - axis.min);
  }
  return axis.precision !== undefined ? roundTo(value, axis.precision) : Number(value.toPrecision(4));
}

export function mapCategorical(axis: CategoricalAxis, rawU: number): string {
  const { categories, weights } = axis;
  if (!categories.length) {
    throw new RangeError(`Categorical axis "${axis.name}" must have at least one category`);
  }
  const u = clampUnit(rawU);
  if (!weights) {
    const idx = Math.min(categories.length - 1, Math.floor(u * categories.length));
    return categories[idx]!;
  }
  if (weights.length !== categories.length) {
    throw new RangeError(`Categorical axis "${axis.name}" weights length must match categories length`);
  }
  let total = 0;
  for (const w of weights) {
    if (!Number.isFinite(w) || w < 0) {
      throw new RangeError(`Categorical axis "${axis.name}" weights must be non-negative finite numbers`);
    }
    total += w;
  }
  if (total <= 0) {
    throw new RangeError(`Categorical axis "${axis.name}" weights must sum to a positive number`);
  }
  const target = u * total;
  let cumulative = 0;
  for (let i = 0; i < categories.length; i += 1) {
    cumulative += weights[i]!;
    if (target < cumulative) return categories[i]!;
  }
  return categories[categories.length - 1]!;
}

export function sampleDirector(
  schema: DirectorSchema,
  sequence: SobolSequence,
  index: number,
): DirectorSample {
  if (sequence.dimensions < schema.axes.length) {
    throw new RangeError(
      `SobolSequence has ${sequence.dimensions} dimensions, but schema "${schema.name}" requires ${schema.axes.length}`,
    );
  }
  const raw = sequence.at(index);
  const point = raw.slice(0, schema.axes.length).map((v) => roundTo(v, 6));
  const quantitative: Record<string, number> = {};
  const categorical: Record<string, string> = {};
  for (let i = 0; i < schema.axes.length; i += 1) {
    const axis = schema.axes[i]!;
    const u = raw[i]!;
    if (axis.kind === 'quantitative') {
      quantitative[axis.name] = mapQuantitative(axis, u);
    } else {
      categorical[axis.name] = mapCategorical(axis, u);
    }
  }
  return { index, point, quantitative, categorical };
}

export function sampleDirectorBatch(
  schema: DirectorSchema,
  sequence: SobolSequence,
  startIndex: number,
  count: number,
): DirectorSample[] {
  const samples: DirectorSample[] = [];
  for (let i = 0; i < count; i += 1) {
    samples.push(sampleDirector(schema, sequence, startIndex + i));
  }
  return samples;
}

export function deriveDirectorSeed(sessionId: string, scene: string): string {
  return deriveSobolSeed(`tulip:director:${sessionId}:${scene}`);
}

export function initStagingDirector(options: {
  seed: string;
  count?: number;
  scramble?: boolean;
}): StagingDirectorInit {
  const count = options.count ?? 4;
  const scrambled = options.scramble ?? true;
  const sequence = new SobolSequence({
    dimensions: STAGING_DIRECTOR_SCHEMA.axes.length,
    seed: options.seed,
    scramble: scrambled,
  });
  return {
    schema: STAGING_DIRECTOR_SCHEMA.name,
    seed: options.seed,
    scrambled,
    slots: sampleDirectorBatch(STAGING_DIRECTOR_SCHEMA, sequence, 0, count),
  };
}

export function initSceneDirector(options: {
  seed: string;
  sceneIndex: number;
  shotCount: number;
  sobolStartIndex?: number;
  scramble?: boolean;
}): DirectorInit {
  const scrambled = options.scramble ?? true;
  const shotCount = Math.max(0, Math.trunc(options.shotCount));
  const sobolStartIndex = options.sobolStartIndex ?? options.sceneIndex * 16;
  const sequence = new SobolSequence({
    dimensions: SCENE_DIRECTOR_SCHEMA.axes.length,
    seed: options.seed,
    scramble: scrambled,
  });
  const scene = sampleDirector(SCENE_DIRECTOR_SCHEMA, sequence, sobolStartIndex);
  const shots = sampleDirectorBatch(SCENE_DIRECTOR_SCHEMA, sequence, sobolStartIndex + 1, shotCount);
  return {
    schema: SCENE_DIRECTOR_SCHEMA.name,
    seed: options.seed,
    scrambled,
    sceneIndex: options.sceneIndex,
    sobolStartIndex,
    scene,
    shots,
  };
}

export function initFallbackDirector(options: {
  seed: string;
  count: number;
  scramble?: boolean;
}): { schema: string; seed: string; scrambled: boolean; samples: readonly DirectorSample[] } {
  const scrambled = options.scramble ?? true;
  const sequence = new SobolSequence({
    dimensions: FALLBACK_ROLL_DIRECTOR_SCHEMA.axes.length,
    seed: options.seed,
    scramble: scrambled,
  });
  return {
    schema: FALLBACK_ROLL_DIRECTOR_SCHEMA.name,
    seed: options.seed,
    scrambled,
    samples: sampleDirectorBatch(FALLBACK_ROLL_DIRECTOR_SCHEMA, sequence, 0, options.count),
  };
}

export function formatDirectorPromptCue(sample: DirectorSample, medium: RollMedium): string {
  const framing = sample.categorical.framing;
  const motion = medium === 'video' ? sample.categorical.camera_motion : undefined;
  const lighting = sample.categorical.lighting;
  const lens = sample.categorical.lens_stock;
  const focal = sample.quantitative.focal_mm;
  const parts = [
    framing,
    motion,
    lighting ? `${lighting} lighting` : undefined,
    lens,
    focal !== undefined ? `${focal}mm lens` : undefined,
  ].filter((part): part is string => Boolean(part));
  return parts.join(', ');
}

export function formatDirectorMidjourneyParams(sample: DirectorSample): string {
  const flags: string[] = [];
  const stylize = sample.quantitative.stylize;
  const chaos = sample.quantitative.chaos;
  if (stylize !== undefined) flags.push(`--s ${Math.round(stylize)}`);
  if (chaos !== undefined && chaos > 0) flags.push(`--c ${Math.round(chaos)}`);
  return flags.join(' ');
}

export function formatDirectorEmbedSummary(init: DirectorInit): string {
  const { categorical, quantitative } = init.scene;
  const parts = [
    categorical.framing,
    categorical.lighting,
    quantitative.focal_mm !== undefined ? `${quantitative.focal_mm}mm` : undefined,
    `sobol#${init.sobolStartIndex} (${init.seed.slice(0, 8)})`,
  ].filter((part): part is string => Boolean(part));
  return parts.join(' · ');
}

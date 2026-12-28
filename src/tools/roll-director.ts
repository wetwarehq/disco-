/**
 * Per-Scene Tulip DIRECTOR [ quantitative | categorical ] + Sobol QMC Sampler.
 *
 * For each scene init, constructs a deterministic DirectorSpec combining
 * categorical glossaries and quantitative knobs, then applies scrambled
 * Sobol Quasi-Monte Carlo sampling over [0, 1)^D so every batch of scenes,
 * branches, or shots achieves exact (t,m,s)-net stratification.
 */

import { createHash } from 'node:crypto';
import {
  GLOSSARY_VERSION,
  categoricalGlossaryFor,
  clampMidjourneyDials,
  quantitativeGlossaryFor,
  type CategoricalEntry,
  type CategoricalKnob,
  type GlossaryMedium,
  type GlossaryStyle,
  type MidjourneyDials,
  type QuantitativeKnob,
} from './roll-glossaries.js';
import { sobolPoints, type SobolScramble } from './sobol.js';

export interface DirectorSpec {
  readonly id: string;
  readonly glossaryVersion: string;
  readonly specHash: string;
  readonly categorical: readonly CategoricalKnob[];
  readonly quantitative: readonly QuantitativeKnob[];
  readonly dim: number;
}

export interface QuantSample {
  readonly id: string;
  readonly space: 'physics' | 'cinematic';
  readonly waterControl?: QuantitativeKnob['waterControl'];
  /** Raw Sobol coordinate in [0, 1). */
  readonly u: number;
  /** Decoded numeric value (strictly latent when space === 'physics'). */
  readonly value: number;
  /** Purely qualitative regime label for user-facing phrasing. */
  readonly regime: string;
  /** Optional shot-prompt shorthand (cinematic knobs only). */
  readonly shotCue?: string;
}

export interface DirectorSample {
  readonly index: number;
  readonly seed: string;
  readonly glossaryVersion: string;
  readonly specHash: string;
  readonly point: readonly number[];
  readonly categorical: Readonly<Record<string, CategoricalEntry>>;
  readonly quantitative: Readonly<Record<string, QuantSample>>;
}

export interface DirectorBatch {
  readonly spec: DirectorSpec;
  readonly seed: string;
  readonly samples: readonly DirectorSample[];
}

export interface SceneDirectorContext {
  readonly sessionId?: string;
  readonly sceneIndex: number;
  readonly universeId?: string;
  readonly concept?: string;
  readonly activeControls?: readonly string[];
  readonly style?: GlossaryStyle;
  readonly medium?: GlossaryMedium;
  readonly scramble?: SobolScramble;
}

function hashHex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function decodeCategorical(knob: CategoricalKnob, u: number): CategoricalEntry {
  const entries = knob.entries;
  const clamped = Math.min(1 - 1e-12, Math.max(0, u));
  const hasWeights = entries.some((e) => typeof e.weight === 'number');
  if (!hasWeights) {
    const idx = Math.min(entries.length - 1, Math.floor(clamped * entries.length));
    return entries[idx]!;
  }
  const total = entries.reduce((sum, e) => sum + (e.weight ?? 1), 0);
  let acc = 0;
  const target = clamped * total;
  for (const entry of entries) {
    acc += entry.weight ?? 1;
    if (target < acc) return entry;
  }
  return entries[entries.length - 1]!;
}

function decodeQuantitative(knob: QuantitativeKnob, u: number): QuantSample {
  const clamped = Math.min(1 - 1e-12, Math.max(0, u));
  const value =
    knob.distribution === 'log-uniform' && knob.min > 0 && knob.max > knob.min
      ? knob.min * Math.pow(knob.max / knob.min, clamped)
      : knob.distribution === 'integer'
        ? Math.min(knob.max, Math.max(knob.min, Math.round(knob.min + clamped * (knob.max - knob.min))))
        : knob.min + clamped * (knob.max - knob.min);
  const rIdx = Math.min(knob.regimes.length - 1, Math.floor(clamped * knob.regimes.length));
  const regime = knob.regimes[rIdx] ?? knob.label;
  let shotCue: string | undefined;
  if (knob.shotCues && knob.shotCues.length > 0) {
    const sIdx = Math.min(knob.shotCues.length - 1, Math.floor(clamped * knob.shotCues.length));
    shotCue = knob.shotCues[sIdx];
  }
  return {
    id: knob.id,
    space: knob.space,
    waterControl: knob.waterControl,
    u: clamped,
    value,
    regime,
    ...(shotCue ? { shotCue } : {}),
  };
}

/**
 * Initialize a per-scene DirectorSpec.
 *
 * Highest-impact knobs are ordered into the lowest Sobol dimensions (d = 0..7)
 * so even small batches (N = 4 = 2^2) get maximal stratification on primary axes.
 */
export function initSceneDirector(ctx: SceneDirectorContext): DirectorSpec {
  const categorical = categoricalGlossaryFor({ style: ctx.style, medium: ctx.medium });
  const quantitative = quantitativeGlossaryFor({
    style: ctx.style,
    medium: ctx.medium,
    activeControls: ctx.activeControls,
  });
  const canonical = JSON.stringify({
    v: GLOSSARY_VERSION,
    cat: categorical.map((k) => [k.id, k.entries.map((e) => e.id)]),
    quant: quantitative.map((k) => [k.id, k.space, k.distribution, k.min, k.max]),
  });
  const specHash = hashHex(canonical).slice(0, 16);
  return {
    id: `director:scene-${ctx.sceneIndex}:${specHash}`,
    glossaryVersion: GLOSSARY_VERSION,
    specHash,
    categorical,
    quantitative,
    dim: categorical.length + quantitative.length,
  };
}

/** Derive a deterministic RQMC seed from scene context (never Math.random). */
export function directorSeed(ctx: SceneDirectorContext): string {
  const material = [
    ctx.sessionId ?? 'session',
    String(ctx.sceneIndex),
    ctx.universeId ?? 'init',
    ctx.concept ?? '',
  ].join('|');
  return hashHex(material).slice(0, 24);
}

/**
 * Apply Sobol Quasi-Monte Carlo sampling to a scene DirectorSpec.
 *
 * Prefer N = 2^m (e.g. 4 stagings, 4 hinge choices, 4 or 8 shots) for exact
 * (t,m,s)-net 1D stratification across every categorical and quantitative knob.
 */
export function sampleDirectorBatch(ctx: SceneDirectorContext, count: number): DirectorBatch {
  const spec = initSceneDirector(ctx);
  const seed = directorSeed(ctx);
  const points = sobolPoints(spec.dim, count, seed, { scramble: ctx.scramble ?? 'digital-shift' });
  const samples: DirectorSample[] = points.map((pt, index) => {
    const categorical: Record<string, CategoricalEntry> = {};
    const quantitative: Record<string, QuantSample> = {};
    let d = 0;
    for (const knob of spec.categorical) {
      categorical[knob.id] = decodeCategorical(knob, pt[d++]!);
    }
    for (const knob of spec.quantitative) {
      quantitative[knob.id] = decodeQuantitative(knob, pt[d++]!);
    }
    return {
      index,
      seed,
      glossaryVersion: spec.glossaryVersion,
      specHash: spec.specHash,
      point: pt,
      categorical,
      quantitative,
    };
  });
  return { spec, seed, samples };
}

/** Format qualitative Director cues for LLM staging prompts (zero SI physics numbers). */
export function formatStagingDirectorBrief(sample: DirectorSample): string {
  const c = sample.categorical;
  const q = sample.quantitative;
  const parts = [
    `setting=${c.setting?.label ?? 'location'}`,
    `interior=${c.interior?.id ?? 'EXT'}`,
    `time=${c.time?.label ?? 'DAY'}`,
    `atmosphere=${c.atmosphere?.label ?? 'drifting mist'}`,
    `surface=${c.surfaceTexture?.label ?? 'weathered concrete'}`,
    `lighting=${c.lighting?.label ?? 'motivated daylight'}`,
    `framing=${c.framing?.label ?? 'wide master'}`,
    `camera=${c.cameraMove?.label ?? 'static'}`,
    `character=${[c.characterSilhouette?.label, c.characterExpression?.label, c.characterPosture?.label].filter(Boolean).join(' / ') || 'poised figure'}`,
    `tone=${c.tone?.label ?? 'tense restraint'}`,
    `tempo=${q.motionTempo?.regime ?? 'steady motion'}`,
  ];
  return parts.join(', ');
}

/** Format visual/cinematic Director cues for image/video shot prompts (no SI physics). */
export function formatShotDirectorCues(
  sample: DirectorSample,
  opts?: { style?: GlossaryStyle; medium?: GlossaryMedium; includeStyleRef?: boolean; includeCharacter?: boolean },
): string {
  const c = sample.categorical;
  const q = sample.quantitative;
  const includeMotion = opts?.medium !== 'image';
  const includeStyleRef = opts?.includeStyleRef ?? true;
  const includeCharacter = opts?.includeCharacter ?? true;
  const cues = [
    includeStyleRef ? c.styleRef?.promptCue : undefined,
    c.framing?.promptCue,
    includeMotion ? c.cameraMove?.promptCue : undefined,
    q.lens?.shotCue ?? q.lens?.regime,
    c.atmosphere?.promptCue,
    c.surfaceTexture?.promptCue,
    includeCharacter ? c.characterSilhouette?.promptCue : undefined,
    includeCharacter ? c.characterExpression?.promptCue : undefined,
    includeCharacter ? c.characterPosture?.promptCue : undefined,
    c.lighting?.promptCue,
    c.palette?.promptCue,
    q.contrastBias?.regime,
  ].filter(Boolean);
  return cues.join(', ');
}

/** Extract bounded Midjourney quantitative dials from a DirectorSample (image medium only). */
export function directorMidjourneyDials(sample: DirectorSample): MidjourneyDials | undefined {
  const stylize = sample.quantitative.stylize?.value;
  const chaos = sample.quantitative.chaos?.value;
  const weird = sample.quantitative.weird?.value;
  if (stylize === undefined && chaos === undefined && weird === undefined) return undefined;
  return clampMidjourneyDials({ stylize, chaos, weird });
}

/** Concise zero-SI summary of non-latent Director cues for Discord's `Director 🎛️` embed field. */
export function formatDirectorEmbedSummary(sample: DirectorSample): string {
  const c = sample.categorical;
  const q = sample.quantitative;
  return [
    c.styleRef?.label,
    c.framing?.label,
    c.atmosphere?.label,
    c.characterSilhouette?.label,
    c.lighting?.label,
    c.palette?.label,
    q.lens?.regime,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Compact audit record for tulip trace `'director'` events (0 Reader bits, replayable). */
export function directorTraceSummary(sample: DirectorSample): Record<string, unknown> {
  return {
    glossary_version: sample.glossaryVersion,
    seed: sample.seed,
    spec_hash: sample.specHash,
    index: sample.index,
    categorical: Object.fromEntries(Object.entries(sample.categorical).map(([k, v]) => [k, v.id])),
    cinematic: Object.fromEntries(
      Object.values(sample.quantitative)
        .filter((q) => q.space === 'cinematic')
        .map((q) => [q.id, q.regime]),
    ),
  };
}

/**
 * Scene Generation Glossaries for Tulip DIRECTOR [ quantitative | categorical ].
 *
 * Every categorical knob has a curated finite glossary of dramatic/cinematic
 * entries. Every quantitative knob defines its bounded range, inverse-CDF
 * distribution, and purely qualitative regime labels so quantitative physics
 * stays strictly in latent space.
 */

export const GLOSSARY_VERSION = '2026-12-28.1' as const;

export type GlossaryStyle = 'photoreal' | 'pseudoreal' | 'anime';
export type GlossaryMedium = 'image' | 'video';

export interface GlossaryFilter {
  readonly style?: GlossaryStyle;
  readonly medium?: GlossaryMedium;
  readonly activeControls?: readonly string[];
}

export interface CategoricalEntry {
  readonly id: string;
  readonly label: string;
  readonly promptCue: string;
  readonly weight?: number;
  readonly styles?: readonly GlossaryStyle[];
  readonly media?: readonly GlossaryMedium[];
}

export interface CategoricalKnob {
  readonly id: string;
  readonly label: string;
  readonly entries: readonly CategoricalEntry[];
  readonly media?: readonly GlossaryMedium[];
}

export type QuantitativeDistribution = 'linear' | 'log-uniform' | 'integer';

export interface QuantitativeKnob {
  readonly id: string;
  readonly label: string;
  readonly space: 'physics' | 'cinematic';
  /** Optional water control key when space === 'physics'. */
  readonly waterControl?: 'angle' | 'speed' | 'height' | 'mass' | 'length' | 'stiffness';
  readonly distribution: QuantitativeDistribution;
  readonly min: number;
  readonly max: number;
  /** Ordered qualitative regime labels spanning u in [0, 1). */
  readonly regimes: readonly string[];
  /** Optional camera/visual shorthand for shot prompts only (never SI physics). */
  readonly shotCues?: readonly string[];
  readonly styles?: readonly GlossaryStyle[];
  readonly media?: readonly GlossaryMedium[];
}

export interface MidjourneyDials {
  readonly stylize?: number;
  readonly chaos?: number;
  readonly weird?: number;
}

// ---------------------------------------------------------------------------
// Categorical Glossaries
// ---------------------------------------------------------------------------

export const TIME_GLOSSARY: readonly CategoricalEntry[] = [
  { id: 'DAY', label: 'DAY', promptCue: 'crisp daylight' },
  { id: 'NIGHT', label: 'NIGHT', promptCue: 'deep night ambience' },
  { id: 'DAWN', label: 'DAWN', promptCue: 'pale pre-sunrise dawn' },
  { id: 'DUSK', label: 'DUSK', promptCue: 'amber last-light dusk' },
] as const;

export const INTERIOR_GLOSSARY: readonly CategoricalEntry[] = [
  { id: 'EXT', label: 'EXT.', promptCue: 'open exterior location' },
  { id: 'INT', label: 'INT.', promptCue: 'enclosed interior space' },
] as const;

export const CAMERA_MOVE_GLOSSARY: readonly CategoricalEntry[] = [
  { id: 'static', label: 'locked-off static', promptCue: 'locked-off static tripod frame' },
  { id: 'handheld', label: 'restless handheld', promptCue: 'urgent handheld camera' },
  { id: 'dolly', label: 'gliding dolly push', promptCue: 'slow gliding dolly push-in' },
  { id: 'tracking', label: 'lateral tracking', promptCue: 'lateral tracking camera' },
  { id: 'crane', label: 'sweeping crane arc', promptCue: 'sweeping overhead crane arc' },
  { id: 'whip', label: 'kinetic whip-pan', promptCue: 'kinetic whip-pan following motion' },
  { id: 'low-drift', label: 'low creeping drift', promptCue: 'low ground-skimming drift' },
  { id: 'orbit', label: 'slow orbital arc', promptCue: 'slow orbital camera arc' },
] as const;

export const LIGHTING_GLOSSARY: readonly CategoricalEntry[] = [
  { id: 'motivated-daylight', label: 'motivated daylight', promptCue: 'natural motivated daylight' },
  { id: 'chiaroscuro', label: 'stark chiaroscuro', promptCue: 'high-contrast chiaroscuro shadows' },
  { id: 'golden-hour', label: 'low golden-hour rake', promptCue: 'low raking golden-hour sunlight' },
  { id: 'neon-practical', label: 'wet neon practicals', promptCue: 'neon practicals reflecting on wet surfaces' },
  { id: 'overcast-soft', label: 'soft overcast wrap', promptCue: 'soft diffused overcast wrap light' },
  { id: 'rim-backlit', label: 'silhouetted rim backlight', promptCue: 'dramatic rim backlighting and dust motes' },
  { id: 'sodium-vapor', label: 'sodium-vapor streetglow', promptCue: 'warm sodium-vapor streetlamp glow' },
  { id: 'tungsten-pool', label: 'isolated tungsten pool', promptCue: 'single overhead tungsten pool in darkness' },
] as const;

export const FRAMING_GLOSSARY: readonly CategoricalEntry[] = [
  { id: 'wide-master', label: 'expansive wide master', promptCue: 'expansive wide establishing master shot' },
  { id: 'low-angle', label: 'imposing low angle', promptCue: 'imposing low-angle hero framing' },
  { id: 'overhead', label: 'top-down god’s-eye', promptCue: 'strict overhead top-down composition' },
  { id: 'dutch-tilt', label: 'unsettled dutch tilt', promptCue: 'subtle unsettled dutch-angle horizon' },
  { id: 'deep-corridor', label: 'deep-focus corridor', promptCue: 'deep-focus perspective lines' },
  { id: 'medium-action', label: 'tight medium action', promptCue: 'tight medium action framing' },
  { id: 'insert-detail', label: 'tactile close insert', promptCue: 'tactile close-up detail shot' },
  { id: 'silhouette-wide', label: 'negative-space silhouette', promptCue: 'stark negative-space silhouette composition' },
] as const;

export const PALETTE_GLOSSARY: readonly CategoricalEntry[] = [
  { id: 'muted-film', label: 'muted Kodak stock', promptCue: 'muted Kodak Portra film palette', styles: ['photoreal', 'pseudoreal'] },
  { id: 'teal-amber', label: 'teal and amber', promptCue: 'cinematic teal shadows and warm amber highlights' },
  { id: 'silver-mono', label: 'silver-gelatin monochrome', promptCue: 'high-contrast silver-gelatin monochrome', styles: ['photoreal', 'pseudoreal'] },
  { id: 'bleach-bypass', label: 'gritty bleach-bypass', promptCue: 'desaturated bleach-bypass steel tones', styles: ['photoreal', 'pseudoreal'] },
  { id: 'pastel-wash', label: 'soft watercolor pastel', promptCue: 'delicate pastel atmospheric wash' },
  { id: 'cobalt-crimson', label: 'cobalt and crimson', promptCue: 'deep cobalt shadows punctuated by crimson accents' },
  { id: 'ochre-dust', label: 'sun-baked ochre', promptCue: 'sun-baked ochre and mineral earth palette' },
  { id: 'phosphor-night', label: 'emerald phosphor night', promptCue: 'nocturnal emerald-phosphor highlights' },
] as const;

export const ANIME_PALETTE_GLOSSARY: readonly CategoricalEntry[] = [
  { id: 'cel-primary', label: 'bold cel primaries', promptCue: 'bold primary cel-shaded palette', styles: ['anime'] },
  { id: 'teal-amber', label: 'teal and amber', promptCue: 'cinematic teal shadows and warm amber highlights', styles: ['anime'] },
  { id: 'twilight-indigo', label: 'twilight indigo', promptCue: 'luminous twilight indigo wash', styles: ['anime'] },
  { id: 'vermilion-ink', label: 'sumi-ink vermilion', promptCue: 'sumi-ink shadows and vermilion accents', styles: ['anime'] },
  { id: 'pastel-wash', label: 'soft watercolor pastel', promptCue: 'delicate pastel atmospheric wash', styles: ['anime'] },
  { id: 'cobalt-crimson', label: 'cobalt and crimson', promptCue: 'deep cobalt shadows punctuated by crimson accents', styles: ['anime'] },
  { id: 'ochre-dust', label: 'sun-baked ochre', promptCue: 'sun-baked ochre and mineral earth palette', styles: ['anime'] },
  { id: 'phosphor-night', label: 'emerald phosphor night', promptCue: 'nocturnal emerald-phosphor highlights', styles: ['anime'] },
] as const;

export const STYLE_OVERLAY_GLOSSARY: Readonly<Record<GlossaryStyle, readonly CategoricalEntry[]>> = {
  anime: [
    { id: 'shinkai-light', label: 'Shinkai light', promptCue: 'Makoto Shinkai cinematic lighting', styles: ['anime'] },
    { id: 'trigger-cel', label: 'Trigger bold cel', promptCue: 'Studio Trigger bold cel shading', styles: ['anime'] },
    { id: 'mappa-grit', label: 'MAPPA gritty realism', promptCue: 'MAPPA gritty realism', styles: ['anime'] },
    { id: 'ufotable-comp', label: 'Ufotable compositing', promptCue: 'Ufotable glowing digital compositing', styles: ['anime'] },
    { id: 'kyoani-pastel', label: 'Kyoto soft pastel', promptCue: 'Kyoto Animation soft pastel', styles: ['anime'] },
    { id: 'cel-90s-grain', label: '90s cel grain', promptCue: '90s cel anime film grain', styles: ['anime'] },
    { id: 'frieren-wash', label: 'watercolor fantasy', promptCue: 'Frieren watercolor fantasy', styles: ['anime'] },
    { id: 'saru-linework', label: 'Science SARU linework', promptCue: 'Science SARU fluid linework', styles: ['anime'] },
  ],
  photoreal: [
    { id: 'anamorphic-35', label: '35mm anamorphic', promptCue: '35mm anamorphic film still, natural daylight', styles: ['photoreal'] },
    { id: 'handheld-portra', label: 'handheld Portra', promptCue: 'handheld documentary cinematography, Kodak Portra', styles: ['photoreal'] },
    { id: 'noir-wet-35', label: 'noir 35mm cinema', promptCue: 'noir high-contrast 35mm cinema, wet reflections', styles: ['photoreal'] },
    { id: 'golden-tele', label: 'golden telephoto', promptCue: 'golden hour telephoto lens, shallow depth of field', styles: ['photoreal'] },
    { id: 'vistavision-wide', label: 'VistaVision wide', promptCue: 'wide VistaVision location shot, motivated lighting', styles: ['photoreal'] },
    { id: 'window-mcu', label: 'soft window MCU', promptCue: 'intimate medium close-up, soft window light', styles: ['photoreal'] },
    { id: 'neon-rain-bokeh', label: 'neon rain bokeh', promptCue: 'neon night street cinematography, rain bokeh', styles: ['photoreal'] },
    { id: 'overhead-muted', label: 'overhead muted stock', promptCue: 'overhead tracking film frame, muted film stock', styles: ['photoreal'] },
  ],
  pseudoreal: [
    { id: 'magritte-daylight', label: 'Magritte daylight', promptCue: 'photoreal 35mm still, calm daylight, one impossible event treated as ordinary', styles: ['pseudoreal'] },
    { id: 'in-camera-practical', label: 'in-camera practical', promptCue: 'in-camera practical effects, real objects behaving impossibly', styles: ['pseudoreal'] },
    { id: 'documentary-anomaly', label: 'documentary anomaly', promptCue: 'handheld documentary footage of an impossible event, Kodak Portra', styles: ['pseudoreal'] },
    { id: 'deadpan-surreal', label: 'deadpan surreal', promptCue: 'deadpan live-action framing, surreal event in a mundane location', styles: ['pseudoreal'] },
    { id: 'sodium-uncanny', label: 'sodium-vapour uncanny', promptCue: 'photoreal night cinematography, sodium-vapour light, uncanny event', styles: ['pseudoreal'] },
    { id: 'crewdson-tableau', label: 'Crewdson tableau', promptCue: 'staged large-format photograph, cinematic dusk light, frozen surreal moment', styles: ['pseudoreal'] },
    { id: 'impossible-weather', label: 'impossible weather', promptCue: 'real location, impossible weather event, natural lens flare', styles: ['pseudoreal'] },
    { id: 'gravity-slip', label: 'gravity slip', promptCue: 'photoreal slow motion, objects defying gravity, real physics everywhere else', styles: ['pseudoreal'] },
  ],
} as const;

export const TONE_GLOSSARY: readonly CategoricalEntry[] = [
  { id: 'tense-restraint', label: 'tense restraint', promptCue: 'held breath, taut restraint' },
  { id: 'kinetic-chaos', label: 'kinetic momentum', promptCue: 'explosive kinetic urgency' },
  { id: 'still-melancholy', label: 'quiet melancholy', promptCue: 'quiet, elegiac stillness' },
  { id: 'deadpan-absurd', label: 'deadpan precision', promptCue: 'cool, deadpan geometric irony' },
  { id: 'mythic-awe', label: 'mythic scale', promptCue: 'monumental mythic gravity' },
  { id: 'noir-dread', label: 'noir suspense', promptCue: 'rain-slick noir foreboding' },
  { id: 'playful-whimsy', label: 'agile whimsy', promptCue: 'buoyant, playful energy' },
  { id: 'clinical-clarity', label: 'clinical clarity', promptCue: 'spare, clinical observational clarity' },
] as const;

export const RHYTHM_GLOSSARY: readonly CategoricalEntry[] = [
  { id: 'long-take', label: 'unbroken long take', promptCue: 'unbroken observational long take' },
  { id: 'staccato', label: 'staccato impact beats', promptCue: 'sharp staccato editorial beats' },
  { id: 'suspended', label: 'suspended apex beat', promptCue: 'lingering suspended moment at the apex' },
  { id: 'pendulum', label: 'pendulum cadence', promptCue: 'rhythmic back-and-forth pendulum cadence' },
] as const;

export const SETTING_ARCHETYPE_GLOSSARY: readonly CategoricalEntry[] = [
  { id: 'rooftop-ledge', label: 'windswept rooftop ledge', promptCue: 'concrete rooftop parapet overlooking the city' },
  { id: 'rain-alley', label: 'rain-slick service alley', promptCue: 'narrow rain-slick urban alley' },
  { id: 'industrial-yard', label: 'steel foundry yard', promptCue: 'cavernous steel warehouse and loading yard' },
  { id: 'glass-atrium', label: 'vaulted glass atrium', promptCue: 'sunlit vaulted glass and stone atrium' },
  { id: 'coastal-pier', label: 'weathered coastal pier', promptCue: 'salt-weathered timber pier over dark water' },
  { id: 'empty-theatre', label: 'empty proscenium stage', promptCue: 'dimly lit empty wooden theatre stage' },
  { id: 'quarry-terrace', label: 'stepped stone quarry', promptCue: 'monumental stepped limestone quarry' },
  { id: 'high-bridge', label: 'suspension bridge deck', promptCue: 'windy steel suspension bridge walkway' },
] as const;

export const CATEGORICAL_GLOSSARY: readonly CategoricalKnob[] = [
  { id: 'time', label: 'Time of Day', entries: TIME_GLOSSARY },
  { id: 'interior', label: 'Interior / Exterior', entries: INTERIOR_GLOSSARY },
  { id: 'lighting', label: 'Lighting Key', entries: LIGHTING_GLOSSARY },
  { id: 'framing', label: 'Framing Grammar', entries: FRAMING_GLOSSARY },
  { id: 'cameraMove', label: 'Camera Movement', entries: CAMERA_MOVE_GLOSSARY, media: ['video'] },
  { id: 'palette', label: 'Color & Stock', entries: PALETTE_GLOSSARY },
  { id: 'tone', label: 'Dramatic Tone', entries: TONE_GLOSSARY },
  { id: 'rhythm', label: 'Editing Rhythm', entries: RHYTHM_GLOSSARY },
  { id: 'setting', label: 'Setting Archetype', entries: SETTING_ARCHETYPE_GLOSSARY },
] as const;

export const ANIME_LENS_SHOT_CUES: readonly string[] = [
  'wide-angle establishing perspective',
  'classic anime layout framing',
  'medium character framing',
  'telephoto compressed backdrop',
] as const;

export const MIDJOURNEY_QUANTITATIVE_GLOSSARY: readonly QuantitativeKnob[] = [
  {
    id: 'stylize',
    label: 'Midjourney Stylize',
    space: 'cinematic',
    distribution: 'integer',
    min: 50,
    max: 750,
    regimes: ['restrained literal rendering', 'balanced stylistic polish', 'expressive artistic flourish', 'high-drama stylization'],
    media: ['image'],
  },
  {
    id: 'chaos',
    label: 'Midjourney Chaos',
    space: 'cinematic',
    distribution: 'integer',
    min: 0,
    max: 40,
    regimes: ['tightly consistent framing', 'subtle compositional variation', 'adventurous variation', 'bold divergent framing'],
    media: ['image'],
  },
  {
    id: 'weird',
    label: 'Midjourney Weird',
    space: 'cinematic',
    distribution: 'integer',
    min: 0,
    max: 250,
    regimes: ['conventional aesthetics', 'mild uncanny accent', 'quirky off-kilter accent', 'surreal idiosyncratic accent'],
    media: ['image'],
  },
] as const;

/** Return categorical knobs gated for style × medium while preserving Sobol dimension alignment and power-of-2 cardinalities. */
export function categoricalGlossaryFor(filter: GlossaryFilter = {}): readonly CategoricalKnob[] {
  const { style } = filter;
  return CATEGORICAL_GLOSSARY.map((knob) => {
    if (knob.id === 'palette' && style === 'anime') {
      return { ...knob, entries: ANIME_PALETTE_GLOSSARY };
    }
    return knob;
  });
}

/** Return quantitative knobs gated for style × medium and active Water controls. */
export function quantitativeGlossaryFor(filter: GlossaryFilter = {}): readonly QuantitativeKnob[] {
  const { style, medium, activeControls } = filter;
  const activeSet = activeControls ? new Set(activeControls) : null;
  const physicsKnobs = QUANTITATIVE_GLOSSARY.filter(
    (k) => k.space === 'physics' && (!activeSet || (k.waterControl && activeSet.has(k.waterControl))),
  );
  const cinematicKnobs = QUANTITATIVE_GLOSSARY.filter((k) => k.space === 'cinematic').map((knob) => {
    if (knob.id === 'lens' && style === 'anime') {
      return { ...knob, shotCues: ANIME_LENS_SHOT_CUES };
    }
    return knob;
  });
  const mjKnobs = medium === 'image' ? MIDJOURNEY_QUANTITATIVE_GLOSSARY : [];
  return [...physicsKnobs, ...cinematicKnobs, ...mjKnobs];
}

function clampInt(value: number | undefined, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Clamp and round Midjourney quantitative flags against MIDJOURNEY_QUANTITATIVE_GLOSSARY bounds. */
export function clampMidjourneyDials(dials?: MidjourneyDials): MidjourneyDials {
  if (!dials) return {};
  const stylizeKnob = MIDJOURNEY_QUANTITATIVE_GLOSSARY[0]!;
  const chaosKnob = MIDJOURNEY_QUANTITATIVE_GLOSSARY[1]!;
  const weirdKnob = MIDJOURNEY_QUANTITATIVE_GLOSSARY[2]!;
  const stylize = clampInt(dials.stylize, stylizeKnob.min, stylizeKnob.max);
  const chaos = clampInt(dials.chaos, chaosKnob.min, chaosKnob.max);
  const weird = clampInt(dials.weird, weirdKnob.min, weirdKnob.max);
  return {
    ...(stylize !== undefined ? { stylize } : {}),
    ...(chaos !== undefined ? { chaos } : {}),
    ...(weird !== undefined ? { weird } : {}),
  };
}

// ---------------------------------------------------------------------------
// Quantitative Glossaries (Latent Physics + Qualitative Cinematic)
// ---------------------------------------------------------------------------

export const QUANTITATIVE_GLOSSARY: readonly QuantitativeKnob[] = [
  // Strictly latent physics dials (never rendered as SI numbers)
  {
    id: 'angle',
    label: 'Launch Arc',
    space: 'physics',
    waterControl: 'angle',
    distribution: 'linear',
    min: 12,
    max: 78,
    regimes: ['a flat skimming pitch', 'a sweeping low arc', 'a high climbing lob', 'a steep near-vertical heave'],
  },
  {
    id: 'speed',
    label: 'Impulse Drive',
    space: 'physics',
    waterControl: 'speed',
    distribution: 'log-uniform',
    min: 1.5,
    max: 24,
    regimes: ['a gentle nudge', 'a brisk throw', 'a hard driving surge', 'a blistering whip-launch'],
  },
  {
    id: 'height',
    label: 'Drop Elevation',
    space: 'physics',
    waterControl: 'height',
    distribution: 'log-uniform',
    min: 0.6,
    max: 18,
    regimes: ['barely off the floor', 'from waist height', 'from a high perch', 'from a dizzying drop'],
  },
  {
    id: 'mass',
    label: 'Heft & Inertia',
    space: 'physics',
    waterControl: 'mass',
    distribution: 'log-uniform',
    min: 0.2,
    max: 25,
    regimes: ['feather-light', 'nimble and balanced', 'heavy and dense', 'a ponderous deadweight'],
  },
  {
    id: 'length',
    label: 'Tether Span',
    space: 'physics',
    waterControl: 'length',
    distribution: 'log-uniform',
    min: 0.4,
    max: 8,
    regimes: ['a tight choked tether', 'a measured swing', 'a wide sweeping span', 'a cavernous pendulum arc'],
  },
  {
    id: 'stiffness',
    label: 'Tension & Snap',
    space: 'physics',
    waterControl: 'stiffness',
    distribution: 'log-uniform',
    min: 4,
    max: 120,
    regimes: ['slack and yielding', 'supple and buoyant', 'taut and springy', 'wire-tight and snapping'],
  },
  // Cinematic continuous dials (rendered as qualitative / camera descriptors)
  {
    id: 'lens',
    label: 'Optical Perspective',
    space: 'cinematic',
    distribution: 'log-uniform',
    min: 20,
    max: 135,
    regimes: ['expansive wide-angle perspective', 'naturalistic classic frame', 'intimate portrait compression', 'tight telephoto compression'],
    shotCues: ['24mm wide-angle lens', '35mm anamorphic lens', '50mm prime lens', '85mm telephoto lens'],
  },
  {
    id: 'cameraHeight',
    label: 'Camera Elevation',
    space: 'cinematic',
    distribution: 'linear',
    min: 0,
    max: 1,
    regimes: ['ground-skimming angle', 'waist-level perspective', 'eye-level vantage', 'elevated gallery vantage'],
  },
  {
    id: 'motionTempo',
    label: 'Motion Tempo',
    space: 'cinematic',
    distribution: 'linear',
    min: 0,
    max: 1,
    regimes: ['languid slow-burn motion', 'measured steady motion', 'brisk decisive motion', 'ferocious snap motion'],
  },
  {
    id: 'contrastBias',
    label: 'Tonal Contrast',
    space: 'cinematic',
    distribution: 'linear',
    min: 0,
    max: 1,
    regimes: ['soft low-contrast haze', 'balanced midtone clarity', 'crisp sculpted contrast', 'stark silhouette contrast'],
  },
] as const;

// ---------------------------------------------------------------------------
// Qualitative Physics-Event Translators (Zero-SI User Surface)
// ---------------------------------------------------------------------------

export function qualitativeRegimeFor(control: string, normalizedU: number): string {
  const knob = QUANTITATIVE_GLOSSARY.find((k) => k.id === control || k.waterControl === control);
  if (!knob || knob.regimes.length === 0) {
    const fallback = ['gently', 'steadily', 'forcefully', 'dramatically'];
    const idx = Math.min(fallback.length - 1, Math.max(0, Math.floor(normalizedU * fallback.length)));
    return fallback[idx]!;
  }
  const idx = Math.min(knob.regimes.length - 1, Math.max(0, Math.floor(normalizedU * knob.regimes.length)));
  return knob.regimes[idx]!;
}

const RELATIVE_SHIFT_LABELS: Readonly<Record<string, readonly string[]>> = {
  speed: ['Much slower pace', 'Slower pace', 'Faster surge', 'Much faster surge'],
  height: ['Much lower perch', 'Lower perch', 'Higher perch', 'Much higher perch'],
  mass: ['Much lighter heft', 'Lighter heft', 'Heavier heft', 'Much heavier heft'],
  length: ['Much shorter span', 'Shorter span', 'Longer span', 'Much longer span'],
  stiffness: ['Much looser tension', 'Looser tension', 'Tighter tension', 'Much tighter tension'],
  angle: ['Much flatter pitch', 'Flatter pitch', 'Steeper pitch', 'Much steeper pitch'],
};

function normalizeValueForKnob(knob: QuantitativeKnob, value: number): number {
  if (knob.distribution === 'log-uniform' && knob.min > 0 && knob.max > knob.min && value > 0) {
    const u = Math.log(value / knob.min) / Math.log(knob.max / knob.min);
    return Math.min(0.999999, Math.max(0, u));
  }
  const span = knob.max - knob.min;
  if (span <= 0) return 0.5;
  return Math.min(0.999999, Math.max(0, (value - knob.min) / span));
}

function formatRegimeLabel(phrase: string): string {
  return phrase.replace(/^a\s+/i, '').replace(/^\w/, (c) => c.toUpperCase());
}

/** Map a qualitative choice index (0..N-1) for a control to a dramatic button/option phrase. */
export function qualitativeChoiceLabel(control: string, index: number, total: number): string {
  const u = total <= 1 ? 0.5 : (index + 0.5) / total;
  const knob = QUANTITATIVE_GLOSSARY.find((k) => k.id === control || k.waterControl === control);
  if (knob && knob.regimes.length > 0) {
    const idx = Math.min(knob.regimes.length - 1, Math.max(0, Math.floor(u * knob.regimes.length)));
    return formatRegimeLabel(knob.regimes[idx]!);
  }
  const defaults = ['Restrained shift', 'Measured shift', 'Bold shift', 'Extreme shift'];
  return defaults[index % defaults.length]!;
}

/**
 * Map a full option list of physical values to faithful, zero-SI qualitative labels.
 *
 * Uses absolute regime labels when the physical values span distinct regimes of the
 * knob's domain, and falls back to relative-shift labels when Water scales options
 * around an existing non-zero value so elevated drops or heavy bodies are never
 * mislabeled as "Barely off the floor" or "Featherlight".
 */
export function qualitativeChoiceLabels(control: string, values: readonly number[]): string[] {
  const knob = QUANTITATIVE_GLOSSARY.find((k) => k.id === control || k.waterControl === control);
  if (!knob || knob.regimes.length === 0 || values.length === 0) {
    return values.map((_, i) => qualitativeChoiceLabel(control, i, values.length));
  }
  const absolute = values.map((v) => {
    const u = normalizeValueForKnob(knob, v);
    const idx = Math.min(knob.regimes.length - 1, Math.max(0, Math.floor(u * knob.regimes.length)));
    return formatRegimeLabel(knob.regimes[idx]!);
  });
  if (new Set(absolute).size === absolute.length) {
    return absolute;
  }
  const rel = RELATIVE_SHIFT_LABELS[control] ?? ['Much less', 'Slightly less', 'Slightly more', 'Much more'];
  return values.map((_, i) => {
    const idx = Math.min(rel.length - 1, Math.floor(((i + 0.5) / values.length) * rel.length));
    return rel[idx]!;
  });
}

/** Describe a physics body qualitatively (no kg, m, radius, or raw SI numbers). */
export function qualitativeBodyDescription(body: {
  id: string;
  material?: string | null;
  shape: string;
  role?: string | null;
}): string {
  const role = body.role?.trim();
  if (role) return role;
  const mat = body.material && body.material !== 'body' ? `${body.material} ` : '';
  const shapeWord =
    body.shape === 'sphere' ? 'sphere'
      : body.shape === 'box' ? 'block'
        : body.shape === 'plane' ? 'floor'
          : 'figure';
  return `${mat}${shapeWord}`.trim();
}

/** Describe a physics contact/trajectory outcome qualitatively (zero SI numbers). */
export function qualitativeOutcomeLine(subject: string, observe: {
  hasContact: boolean;
  contactWith?: string;
  impactIntensity: 'soft' | 'firm' | 'hard' | 'violent';
  rose: boolean;
  oscillates: boolean;
  submerged?: number;
  displaced: boolean;
}): string {
  const parts: string[] = [];
  if (observe.rose) parts.push(`${subject} lifts toward its apex`);
  else if (observe.displaced) parts.push(`${subject} gathers momentum`);
  else parts.push(`${subject} holds poised in place`);

  if (observe.hasContact) {
    const verb =
      observe.impactIntensity === 'violent' ? 'slams'
        : observe.impactIntensity === 'hard' ? 'strikes'
          : observe.impactIntensity === 'firm' ? 'meets'
            : 'brushes';
    const target = observe.contactWith && observe.contactWith !== 'ground' ? observe.contactWith : 'the ground';
    parts.push(`${verb} ${target}`);
  }
  if (observe.oscillates) parts.push('settles into a rhythmic swing');
  if (typeof observe.submerged === 'number' && observe.submerged > 0.05) {
    parts.push(observe.submerged > 0.85 ? 'sinks beneath the surface' : 'rides the waterline');
  }
  return parts.join(', ') + '.';
}

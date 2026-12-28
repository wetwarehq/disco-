import { describe, expect, it } from 'vitest';
import {
  ANIME_LENS_SHOT_CUES,
  ANIME_PALETTE_GLOSSARY,
  CATEGORICAL_GLOSSARY,
  CHARACTER_EXPRESSION_GLOSSARY,
  CHARACTER_POSTURE_GLOSSARY,
  CHARACTER_SILHOUETTE_GLOSSARY,
  ENVIRONMENT_ATMOSPHERE_GLOSSARY,
  ENVIRONMENT_SURFACE_GLOSSARY,
  GLOSSARY_VERSION,
  MIDJOURNEY_QUANTITATIVE_GLOSSARY,
  QUANTITATIVE_GLOSSARY,
  STYLE_OVERLAY_GLOSSARY,
  categoricalGlossaryFor,
  clampMidjourneyDials,
  isGenericAnimeStyleRef,
  qualitativeChoiceLabels,
  quantitativeGlossaryFor,
  type GlossaryMedium,
  type GlossaryStyle,
} from '../src/tools/roll-glossaries.js';

const STYLES: readonly GlossaryStyle[] = ['photoreal', 'pseudoreal', 'anime'];
const MEDIA: readonly GlossaryMedium[] = ['image', 'video'];
const SI_LEAK_RE = /\b\d+(?:\.\d+)?\s*(?:kg|m\/s|m\b|N\/m|degrees?|rad|J\b|s\b)/i;
const FILM_STOCK_RE = /\b(?:kodak|portra|silver-gelatin|bleach-bypass|35mm anamorphic)\b/i;

function isPowerOfTwo(n: number): boolean {
  return n >= 2 && (n & (n - 1)) === 0;
}

describe('Scene Generation Glossaries invariants', () => {
  it('exports a non-empty version tag for replay provenance', () => {
    expect(GLOSSARY_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}\.\d+$/);
  });

  it('keeps categorical knob IDs, entry IDs unique, concise, and power-of-2 sized', () => {
    const knobIds = new Set(CATEGORICAL_GLOSSARY.map((k) => k.id));
    expect(knobIds.size).toBe(CATEGORICAL_GLOSSARY.length);

    for (const style of STYLES) {
      for (const medium of MEDIA) {
        const knobs = categoricalGlossaryFor({ style, medium });
        expect(knobs.length).toBe(CATEGORICAL_GLOSSARY.length);
        for (const knob of knobs) {
          expect(isPowerOfTwo(knob.entries.length)).toBe(true);
          const entryIds = new Set(knob.entries.map((e) => e.id));
          expect(entryIds.size).toBe(knob.entries.length);
          for (const entry of knob.entries) {
            expect(entry.promptCue.length).toBeGreaterThan(0);
            expect(entry.promptCue.length).toBeLessThanOrEqual(style === 'pseudoreal' ? 80 : 52);
            expect(entry.promptCue).not.toMatch(SI_LEAK_RE);
          }
        }
      }
    }
  });

  it('defines pseudoreal overlays as photoreal footage with one surreal event', () => {
    expect(STYLE_OVERLAY_GLOSSARY.pseudoreal).toEqual([
      {
        id: 'magritte-daylight',
        label: 'Magritte daylight',
        promptCue: 'photoreal 35mm still, calm daylight, one impossible event treated as ordinary',
        styles: ['pseudoreal'],
      },
      {
        id: 'in-camera-practical',
        label: 'in-camera practical',
        promptCue: 'in-camera practical effects, real objects behaving impossibly',
        styles: ['pseudoreal'],
      },
      {
        id: 'documentary-anomaly',
        label: 'documentary anomaly',
        promptCue: 'handheld documentary footage of an impossible event, Kodak Portra',
        styles: ['pseudoreal'],
      },
      {
        id: 'deadpan-surreal',
        label: 'deadpan surreal',
        promptCue: 'deadpan live-action framing, surreal event in a mundane location',
        styles: ['pseudoreal'],
      },
      {
        id: 'sodium-uncanny',
        label: 'sodium-vapour uncanny',
        promptCue: 'photoreal night cinematography, sodium-vapour light, uncanny event',
        styles: ['pseudoreal'],
      },
      {
        id: 'crewdson-tableau',
        label: 'Crewdson tableau',
        promptCue: 'staged large-format photograph, cinematic dusk light, frozen surreal moment',
        styles: ['pseudoreal'],
      },
      {
        id: 'impossible-weather',
        label: 'impossible weather',
        promptCue: 'real location, impossible weather event, natural lens flare',
        styles: ['pseudoreal'],
      },
      {
        id: 'gravity-slip',
        label: 'gravity slip',
        promptCue: 'photoreal slow motion, objects defying gravity, real physics everywhere else',
        styles: ['pseudoreal'],
      },
    ]);
  });

  it('gates anime palette and lens cues away from live-action film-stock phrasing', () => {
    const animeCat = categoricalGlossaryFor({ style: 'anime', medium: 'image' });
    const palette = animeCat.find((k) => k.id === 'palette');
    expect(palette?.entries).toEqual(ANIME_PALETTE_GLOSSARY);
    for (const entry of palette!.entries) {
      expect(entry.promptCue).not.toMatch(FILM_STOCK_RE);
    }

    const animeQuant = quantitativeGlossaryFor({ style: 'anime', medium: 'image' });
    const lens = animeQuant.find((k) => k.id === 'lens');
    expect(lens?.shotCues).toEqual(ANIME_LENS_SHOT_CUES);
    for (const cue of lens!.shotCues ?? []) {
      expect(cue).not.toMatch(FILM_STOCK_RE);
    }
  });

  it('includes Midjourney quantitative knobs only for image medium and validates bounds', () => {
    const imageKnobs = quantitativeGlossaryFor({ style: 'photoreal', medium: 'image' });
    const videoKnobs = quantitativeGlossaryFor({ style: 'photoreal', medium: 'video' });
    for (const mj of MIDJOURNEY_QUANTITATIVE_GLOSSARY) {
      expect(imageKnobs.some((k) => k.id === mj.id)).toBe(true);
      expect(videoKnobs.some((k) => k.id === mj.id)).toBe(false);
    }

    for (const knob of [...QUANTITATIVE_GLOSSARY, ...MIDJOURNEY_QUANTITATIVE_GLOSSARY]) {
      expect(Number.isFinite(knob.min)).toBe(true);
      expect(Number.isFinite(knob.max)).toBe(true);
      expect(knob.max).toBeGreaterThan(knob.min);
      if (knob.distribution === 'log-uniform') {
        expect(knob.min).toBeGreaterThan(0);
      }
      expect(isPowerOfTwo(knob.regimes.length)).toBe(true);
      for (const regime of knob.regimes) {
        expect(regime).not.toMatch(SI_LEAK_RE);
      }
    }
  });

  it('clamps and rounds Midjourney dials against glossary bounds', () => {
    expect(clampMidjourneyDials({ stylize: 10, chaos: 99, weird: -5 })).toEqual({
      stylize: 50,
      chaos: 40,
      weird: 0,
    });
    expect(clampMidjourneyDials({ stylize: 249.6, chaos: 12.2, weird: 120.4 })).toEqual({
      stylize: 250,
      chaos: 12,
      weird: 120,
    });
    expect(clampMidjourneyDials({ stylize: Number.NaN })).toEqual({});
  });

  it('provides 8 style overlays per RollStyle with unique IDs', () => {
    for (const style of STYLES) {
      const overlays = STYLE_OVERLAY_GLOSSARY[style];
      expect(overlays).toHaveLength(8);
      expect(new Set(overlays.map((e) => e.id)).size).toBe(8);
    }
  });

  it('produces zero-SI qualitativeChoiceLabels for all physics controls', () => {
    for (const ctrl of ['angle', 'speed', 'height', 'mass', 'length', 'stiffness']) {
      const labels = qualitativeChoiceLabels(ctrl, [1, 2, 5, 10]);
      expect(labels).toHaveLength(4);
      for (const label of labels) {
        expect(label).not.toMatch(SI_LEAK_RE);
      }
    }
  });

  it('hardens environment and character categorical glossaries with power-of-2 cardinality', () => {
    expect(ENVIRONMENT_ATMOSPHERE_GLOSSARY).toHaveLength(8);
    expect(ENVIRONMENT_SURFACE_GLOSSARY).toHaveLength(8);
    expect(CHARACTER_SILHOUETTE_GLOSSARY).toHaveLength(8);
    expect(CHARACTER_EXPRESSION_GLOSSARY).toHaveLength(8);
    expect(CHARACTER_POSTURE_GLOSSARY).toHaveLength(4);

    const ids = new Set(CATEGORICAL_GLOSSARY.map((k) => k.id));
    for (const required of [
      'atmosphere',
      'surfaceTexture',
      'characterSilhouette',
      'characterExpression',
      'characterPosture',
      'styleRef',
    ]) {
      expect(ids.has(required)).toBe(true);
    }
  });

  it('requires specific named anime style references and rejects generic anime filler', () => {
    const animeCat = categoricalGlossaryFor({ style: 'anime', medium: 'image' });
    const styleRef = animeCat.find((k) => k.id === 'styleRef');
    expect(styleRef?.entries).toEqual(STYLE_OVERLAY_GLOSSARY.anime);
    for (const entry of STYLE_OVERLAY_GLOSSARY.anime) {
      expect(isGenericAnimeStyleRef(entry.promptCue)).toBe(false);
    }

    for (const generic of [
      'anime style',
      'modern anime',
      'rainy anime',
      'cinematic anime lighting at sunrise',
      '2D anime',
      'cinematic anime lighting',
      'expressive cel shading',
      'cel shading',
      'stylized anime aesthetic',
    ]) {
      expect(isGenericAnimeStyleRef(generic)).toBe(true);
    }

    for (const specific of [
      'Studio Trigger expressive cel shading',
      'Satoshi Kon Madhouse sharp psychological realism',
      '1990s OVA cel anime grain',
    ]) {
      expect(isGenericAnimeStyleRef(specific)).toBe(false);
    }
  });
});

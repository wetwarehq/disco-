import { describe, expect, it } from 'vitest';
import {
  directorMidjourneyDials,
  directorTraceSummary,
  formatShotDirectorCues,
  formatStagingDirectorBrief,
  sampleDirectorBatch,
} from '../src/tools/roll-director.js';
import {
  CATEGORICAL_GLOSSARY,
  GLOSSARY_VERSION,
  QUANTITATIVE_GLOSSARY,
  qualitativeChoiceLabel,
} from '../src/tools/roll-glossaries.js';

const SI_LEAK_RE = /\b\d+(?:\.\d+)?\s*(?:kg|m\/s|m\b|N\/m|degrees?|rad|J\b|s\b)/i;

describe('Scene Generation Glossaries & Sobol Director', () => {
  it('stratifies categorical and quantitative knobs across N=4 scene stagings', () => {
    const batch = sampleDirectorBatch({ sessionId: 'sess-1', sceneIndex: 0, concept: 'two crates on a pier' }, 4);
    expect(batch.samples).toHaveLength(4);
    expect(batch.spec.dim).toBe(CATEGORICAL_GLOSSARY.length + QUANTITATIVE_GLOSSARY.length);

    // 4-point Sobol net hits all 4 quartiles on every 1D marginal (including 2-category interior: 2 EXT, 2 INT)
    const interiors = batch.samples.map((s) => s.categorical.interior!.id);
    expect(interiors.filter((x) => x === 'EXT')).toHaveLength(2);
    expect(interiors.filter((x) => x === 'INT')).toHaveLength(2);

    // 8-entry glossaries produce 4 distinct picks in a 4-point Sobol batch
    const lightings = new Set(batch.samples.map((s) => s.categorical.lighting!.id));
    expect(lightings.size).toBe(4);
    const framings = new Set(batch.samples.map((s) => s.categorical.framing!.id));
    expect(framings.size).toBe(4);
  });

  it('replays identically from the same scene context', () => {
    const ctx = { sessionId: 'sess-42', sceneIndex: 2, universeId: 'sha256:abc', concept: 'pendulum' };
    const b1 = sampleDirectorBatch(ctx, 4);
    const b2 = sampleDirectorBatch(ctx, 4);
    expect(b1.seed).toBe(b2.seed);
    expect(b1.samples).toEqual(b2.samples);
  });

  it('keeps staging briefs, shot cues, trace summaries, and choice labels free of SI physics leaks', () => {
    const batch = sampleDirectorBatch({ sessionId: 'sess-9', sceneIndex: 1, concept: 'falling crate' }, 4);
    for (const s of batch.samples) {
      expect(formatStagingDirectorBrief(s)).not.toMatch(SI_LEAK_RE);
      expect(formatShotDirectorCues(s)).not.toMatch(SI_LEAK_RE);
      expect(JSON.stringify(directorTraceSummary(s))).not.toMatch(SI_LEAK_RE);
    }
    for (const ctrl of ['angle', 'speed', 'height', 'mass', 'length', 'stiffness']) {
      for (let i = 0; i < 4; i++) {
        expect(qualitativeChoiceLabel(ctrl, i, 4)).not.toMatch(SI_LEAK_RE);
      }
    }
  });

  it('records glossary_version in trace summaries and gates cues/dials by style and medium', () => {
    const imgBatch = sampleDirectorBatch(
      { sessionId: 'sess-img', sceneIndex: 0, concept: 'rooftop sprint', style: 'anime', medium: 'image' },
      4,
    );
    for (const s of imgBatch.samples) {
      expect(directorTraceSummary(s).glossary_version).toBe(GLOSSARY_VERSION);
      const dials = directorMidjourneyDials(s);
      expect(dials?.stylize).toBeGreaterThanOrEqual(50);
      expect(dials?.stylize).toBeLessThanOrEqual(750);
      const cues = formatShotDirectorCues(s, { style: 'anime', medium: 'image' });
      expect(cues).not.toContain(s.categorical.cameraMove!.promptCue);
      expect(cues).not.toMatch(/\b(?:kodak|portra|bleach-bypass|35mm anamorphic)\b/i);
    }

    const vidBatch = sampleDirectorBatch(
      { sessionId: 'sess-vid', sceneIndex: 0, concept: 'rooftop sprint', style: 'photoreal', medium: 'video' },
      4,
    );
    for (const s of vidBatch.samples) {
      expect(directorMidjourneyDials(s)).toBeUndefined();
      const cues = formatShotDirectorCues(s, { style: 'photoreal', medium: 'video' });
      expect(cues).toContain(s.categorical.cameraMove!.promptCue);
    }
  });

  it('surfaces hardened environment, character, and specific anime styleRef cues in briefs and shot prompts', () => {
    const batch = sampleDirectorBatch(
      { sessionId: 'sess-hardened', sceneIndex: 0, concept: 'rooftop duel', style: 'anime', medium: 'image' },
      4,
    );
    const styleRefs = new Set<string>();
    for (const s of batch.samples) {
      const brief = formatStagingDirectorBrief(s);
      expect(brief).toContain(`atmosphere=${s.categorical.atmosphere!.label}`);
      expect(brief).toContain(`surface=${s.categorical.surfaceTexture!.label}`);
      expect(brief).toContain(`character=${s.categorical.characterSilhouette!.label}`);

      const cuesWithCast = formatShotDirectorCues(s, { style: 'anime', medium: 'image', includeCharacter: true });
      expect(cuesWithCast).toContain(s.categorical.styleRef!.promptCue);
      expect(cuesWithCast).toContain(s.categorical.atmosphere!.label);
      expect(cuesWithCast).toContain(s.categorical.surfaceTexture!.label);
      expect(cuesWithCast).toContain(s.categorical.characterSilhouette!.label);
      expect(cuesWithCast).toContain(s.categorical.characterExpression!.label);
      expect(cuesWithCast).toContain(s.categorical.characterPosture!.label);
      expect(cuesWithCast).toContain(s.quantitative.contrastBias!.regime);
      expect(cuesWithCast.length).toBeLessThanOrEqual(290);
      expect(cuesWithCast).not.toMatch(/\b(?:expressive cel shading|cinematic anime lighting)\b/i);

      const cuesObjectOnly = formatShotDirectorCues(s, { style: 'anime', medium: 'image' });
      expect(cuesObjectOnly).not.toContain(s.categorical.characterSilhouette!.label);
      expect(cuesObjectOnly).not.toContain(s.categorical.characterExpression!.label);
      expect(cuesObjectOnly).not.toContain(s.categorical.characterPosture!.label);
      styleRefs.add(s.categorical.styleRef!.id);
    }
    expect(styleRefs.size).toBeGreaterThanOrEqual(2);
  });
});

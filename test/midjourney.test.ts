import { describe, expect, it } from 'vitest';
import { midjourneyFlags, stripMidjourneyFlags } from '../src/tools/midjourney.js';

describe('Midjourney parameters', () => {
  it.each([
    ['photoreal', '16:9', '--ar 16:9 --raw'],
    ['pseudoreal', '3:2', '--ar 3:2 --raw'],
    ['anime', '9:16', '--niji --ar 9:16'],
  ] as const)('formats %s flags', (style, aspectRatio, expected) => {
    expect(midjourneyFlags(style, aspectRatio)).toBe(expected);
  });

  it('strips raw, thinking, and niji flags from the end of a prompt', () => {
    expect(stripMidjourneyFlags('a cinematic fox --raw --thinking --niji')).toBe('a cinematic fox');
  });

  it('appends bounded quantitative glossary dials and omits zero chaos/weird', () => {
    expect(midjourneyFlags('photoreal', '239:100', { stylize: 250, chaos: 15, weird: 80 })).toBe(
      '--ar 239:100 --raw --s 250 --c 15 --w 80',
    );
    expect(midjourneyFlags('anime', '16:9', { stylize: 9999, chaos: 0, weird: -10 })).toBe(
      '--niji --ar 16:9 --s 750',
    );
  });
});

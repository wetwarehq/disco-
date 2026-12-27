import { describe, expect, it } from 'vitest';
import { midjourneyFlags, stripMidjourneyFlags } from '../src/tools/midjourney.js';

describe('Midjourney parameters', () => {
  it.each([
    ['photoreal', '16:9', '--ar 16:9 --raw'],
    ['pseudoreal', '3:2', '--ar 3:2'],
    ['anime', '9:16', '--niji --ar 9:16'],
  ] as const)('formats %s flags', (style, aspectRatio, expected) => {
    expect(midjourneyFlags(style, aspectRatio)).toBe(expected);
  });

  it('strips raw, thinking, and niji flags from the end of a prompt', () => {
    expect(stripMidjourneyFlags('a cinematic fox --raw --thinking --niji')).toBe('a cinematic fox');
  });
});

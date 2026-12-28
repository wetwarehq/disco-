import { describe, expect, it } from 'vitest';
import type { Fetch } from '../src/context/github.js';
import { FALLBACK_STYLES, rollImages } from '../src/tools/roll.js';

const response = (content: string, status = 200): Response =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status });

function stubFetch(responses: (Response | Error)[]) {
  const calls: { input: RequestInfo | URL; init?: RequestInit }[] = [];
  const fetchFn: Fetch = async (input, init) => {
    calls.push({ input, init });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    if (!next) throw new Error('unexpected fetch call');
    return next;
  };
  return { calls, fetchFn };
}

const opts = (fetchFn: Fetch) => ({ apiKey: 'test-key', model: '~google/gemini-helium-latest', fetchFn });

describe('rollImages', () => {
  it('sends description text and image parts with low temperature', async () => {
    const { calls, fetchFn } = stubFetch([
      response('"a girl with a koi umbrella in rain"'),
      response('["Makoto Shinkai rainy anime"]'),
    ]);
    const prompts = await rollImages(
      { text: 'a girl with a koi umbrella in rain', imageUrl: 'https://example.test/koi.png', count: 1 },
      opts(fetchFn),
    );
    const body = JSON.parse(String(calls[0]!.init?.body));
    expect(body.model).toBe('~google/gemini-helium-latest');
    expect(body.temperature).toBe(0.2);
    expect(body.max_tokens).toBe(300);
    expect(body.reasoning).toEqual({ enabled: false });
    expect(body.messages[1].content).toEqual([
      { type: 'text', text: 'a girl with a koi umbrella in rain' },
      { type: 'image_url', image_url: { url: 'https://example.test/koi.png' } },
    ]);
    expect(prompts[0]).toBe('a girl with a koi umbrella in rain, Makoto Shinkai rainy anime --niji --ar 2:3');
  });

  it('caps long descriptions at a word boundary', async () => {
    const longDescription = 'word '.repeat(50);
    const { fetchFn } = stubFetch([response(longDescription), response('["soft anime"]')]);
    const [prompt] = await rollImages({ text: 'subject', count: 1 }, opts(fetchFn));
    const description = prompt!.slice(0, prompt!.indexOf(', '));
    expect(description.length).toBeLessThanOrEqual(140);
    expect(description.endsWith('word')).toBe(true);
  });

  it('searches with the web plugin and keeps returned style order', async () => {
    const { calls, fetchFn } = stubFetch([
      response('a koi umbrella'),
      response('Here are styles: ["Style A", "Style B", "Style A", 4, "Style C"]'),
    ]);
    const prompts = await rollImages({ text: 'subject', count: 3 }, opts(fetchFn));
    const body = JSON.parse(String(calls[1]!.init?.body));
    expect(body.plugins).toEqual([{ id: 'web', max_results: 5 }]);
    expect(body.temperature).toBe(0.7);
    expect(body.max_tokens).toBe(2000);
    expect(body.reasoning).toEqual({ effort: 'low', exclude: true });
    expect(prompts).toEqual([
      'a koi umbrella, Style A --niji --ar 2:3',
      'a koi umbrella, Style B --niji --ar 2:3',
      'a koi umbrella, Style C --niji --ar 2:3',
    ]);
  });

  it('pads short style results with unused fallback styles', async () => {
    const duplicate = FALLBACK_STYLES[1]!.toLowerCase();
    const { fetchFn } = stubFetch([
      response('a koi umbrella'),
      response(JSON.stringify([duplicate, 'Style B'])),
    ]);
    const prompts = await rollImages({ text: 'subject', count: 4 }, opts(fetchFn));

    expect(prompts).toEqual([
      `a koi umbrella, ${duplicate} --niji --ar 2:3`,
      'a koi umbrella, Style B --niji --ar 2:3',
      `a koi umbrella, ${FALLBACK_STYLES[0]} --niji --ar 2:3`,
      `a koi umbrella, ${FALLBACK_STYLES[2]} --niji --ar 2:3`,
    ]);
  });

  it('caps the requested count at eight', async () => {
    const manyStyles = JSON.stringify(Array.from({ length: 10 }, (_, index) => `style ${index + 1}`));
    const { fetchFn } = stubFetch([response('subject'), response(manyStyles)]);
    const prompts = await rollImages({ text: 'subject', count: 20 }, opts(fetchFn));
    expect(prompts).toHaveLength(8);
    expect(prompts[7]).toBe('subject, style 8 --niji --ar 2:3');
  });

  it('uses fallback styles if style search fails', async () => {
    const { fetchFn } = stubFetch([response('subject'), new Error('style search unavailable')]);
    const prompts = await rollImages({ text: 'subject', count: 2 }, opts(fetchFn));
    expect(prompts).toEqual(
      FALLBACK_STYLES.slice(0, 2).map((style) => `subject, ${style} --niji --ar 2:3`),
    );
  });

  it('preserves describe failure details and cause', async () => {
    const { fetchFn } = stubFetch([response('', 401)]);
    const failure = rollImages({ text: 'subject', count: 1 }, opts(fetchFn));
    await expect(failure).rejects.toThrow('describe failed: OpenRouter 401');
    await expect(failure).rejects.toMatchObject({
      cause: expect.objectContaining({ message: 'OpenRouter 401' }),
    });
  });

  it('throws if neither text nor image is provided', async () => {
    const { calls, fetchFn } = stubFetch([]);
    await expect(rollImages({ count: 1 }, opts(fetchFn))).rejects.toThrow('text or image required');
    expect(calls).toHaveLength(0);
  });

  it('formats photoreal and pseudoreal image prompts and strips Midjourney flags for video medium', async () => {
    const { fetchFn: photoFetch } = stubFetch([
      response('neon alley rain'),
      response('["35mm anamorphic film still"]'),
    ]);
    const photoreal = await rollImages({ text: 'rain', count: 1, style: 'photoreal', medium: 'image' }, opts(photoFetch));
    expect(photoreal).toEqual(['neon alley rain, 35mm anamorphic film still --ar 239:100 --raw']);

    const { fetchFn: pseudoFetch } = stubFetch([
      response('floating shrine'),
      response('["painterly 3D film still"]'),
    ]);
    const pseudoreal = await rollImages({ text: 'shrine', count: 1, style: 'pseudoreal', medium: 'image' }, opts(pseudoFetch));
    expect(pseudoreal).toEqual(['floating shrine, painterly 3D film still --ar 16:9']);

    const { fetchFn: videoFetch } = stubFetch([
      response('train crossing viaduct'),
      response('["handheld 35mm tracking shot"]'),
    ]);
    const video = await rollImages({ text: 'train', count: 1, style: 'photoreal', medium: 'video' }, opts(videoFetch));
    expect(video).toEqual(['train crossing viaduct, handheld 35mm tracking shot, smooth cinematic camera motion']);
    expect(video[0]).not.toContain('--ar');
    expect(video[0]).not.toContain('--niji');
  });

  it('applies deterministic glossary cues and bounded Midjourney dials when directorSeed is set', async () => {
    const run = async (medium: 'image' | 'video') => {
      const { fetchFn } = stubFetch([response('lantern pier'), response('["cel anime"]')]);
      return rollImages(
        { text: 'lantern pier', count: 1, style: 'anime', medium, directorSeed: 'seed-7' },
        opts(fetchFn),
      );
    };
    const [imgA] = await run('image');
    const [imgB] = await run('image');
    expect(imgA).toBe(imgB);
    expect(imgA).toMatch(/--niji --ar 2:3 --s \d+/);
    expect(imgA).not.toMatch(/\b(?:kodak|portra|bleach-bypass|35mm anamorphic)\b/i);

    const [vid] = await run('video');
    expect(vid).not.toMatch(/--(?:ar|niji|s|c|w)\b/);
    expect(vid).toContain('smooth cinematic camera motion');
  });

  it('rejects generic anime LLM styles and replaces them with specific named studio/director references', async () => {
    const { fetchFn } = stubFetch([
      response('rainy overpass'),
      response('["rainy anime", "modern anime", "expressive cel shading", "Studio Trigger expressive cel shading"]'),
    ]);
    const prompts = await rollImages({ text: 'rainy overpass', count: 3, style: 'anime' }, opts(fetchFn));
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toContain('Studio Trigger expressive cel shading');
    expect(prompts[1]).toContain(FALLBACK_STYLES[0]);
    expect(prompts[2]).toContain(FALLBACK_STYLES[1]);
    for (const prompt of prompts) {
      expect(prompt).not.toMatch(/\b(?:rainy anime|modern anime)\b/i);
    }
  });
});

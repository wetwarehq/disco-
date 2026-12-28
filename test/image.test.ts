import { describe, expect, it, vi } from 'vitest';
import { makeImage, midjourneyFlags } from '../src/tools/image.js';

function producerResponse(value: unknown, status = 200): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(value) } }],
    }),
    { status },
  );
}

function mockFetch(response: Response) {
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => response);
}

function producerUserMessage(fetchFn: ReturnType<typeof mockFetch>): string | undefined {
  const body = JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body)) as {
    messages: { content: string }[];
  };
  return body.messages[1]?.content;
}

describe('Midjourney image prompts', () => {
  it.each([
    ['photoreal', '16:9', '--ar 16:9 --raw'],
    ['pseudoreal', '3:2', '--ar 3:2 --raw'],
    ['anime', '9:16', '--niji --ar 9:16'],
  ] as const)('uses %s flags', (style, aspectRatio, expected) => {
    expect(midjourneyFlags(style, aspectRatio)).toBe(expected);
  });

  it('defines pseudoreal as a photoreal image with an ordinary impossible event', async () => {
    const fetchFn = mockFetch(producerResponse({ style: 'pseudoreal', prompt: 'a floating apple', aspect_ratio: '3:2' }));
    await makeImage({ text: 'a floating apple', style: 'pseudoreal' }, {
      apiKey: 'test-key',
      producerModel: 'producer',
      fetchFn,
    });
    const body = JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body)) as {
      messages: { content: string }[];
    };
    expect(body.messages[0]?.content).toContain(
      'pseudoreal (looks like a real photograph or film still, but captures one impossible event as if it were ordinary: real lenses, light, physics and textures; never CGI, 3D render, painterly or game-like)',
    );
  });

  it('lets an explicit input style override the producer style', async () => {
    const fetchFn = mockFetch(producerResponse({ style: 'photoreal', prompt: 'a fox', aspect_ratio: '1:1' }));

    await expect(
      makeImage({ text: 'a fox', style: 'anime' }, { apiKey: 'test-key', producerModel: 'producer', fetchFn }),
    ).resolves.toEqual({ style: 'anime', prompt: 'a fox --niji --ar 1:1' });
    expect(producerUserMessage(fetchFn)).toBe('a fox\n\nStyle: anime');
  });

  it('strips producer flags and replaces them with the selected style and aspect ratio', async () => {
    const fetchFn = mockFetch(
      producerResponse({
        style: 'photoreal',
        prompt: 'a marble in flight --niji --ar 1:1 --style expressive --s 200',
        aspect_ratio: '2:3',
      }),
    );

    await expect(makeImage({ text: 'marble' }, { apiKey: 'test-key', producerModel: 'producer', fetchFn })).resolves.toEqual({
      style: 'photoreal',
      prompt: 'a marble in flight --ar 2:3 --raw',
    });
  });

  it('drops Midjourney flags that appear in the middle of the producer prompt', async () => {
    const fetchFn = mockFetch(
      producerResponse({
        style: 'photoreal',
        prompt: 'neon street --v 6, rain, crowds',
      }),
    );

    await expect(
      makeImage({ text: 'neon street' }, { apiKey: 'test-key', producerModel: 'producer', fetchFn }),
    ).resolves.toEqual({ style: 'photoreal', prompt: 'neon street --ar 16:9 --raw' });
  });

  it('preserves double hyphens that are not preceded by whitespace', async () => {
    const fetchFn = mockFetch(
      producerResponse({
        style: 'photoreal',
        prompt: 'a sword--sharp edge, dusk',
      }),
    );

    await expect(
      makeImage({ text: 'a sharp sword' }, { apiKey: 'test-key', producerModel: 'producer', fetchFn }),
    ).resolves.toEqual({ style: 'photoreal', prompt: 'a sword--sharp edge, dusk --ar 16:9 --raw' });
  });

  it('strips producer flags before bounding a long prompt', async () => {
    const body = `${'word '.repeat(118)}words`;
    const fetchFn = mockFetch(
      producerResponse({
        style: 'photoreal',
        prompt: `${body} --ar 16:9 --raw`,
        aspect_ratio: '16:9',
      }),
    );

    const result = await makeImage(
      { text: 'long image prompt' },
      { apiKey: 'test-key', producerModel: 'producer', fetchFn },
    );

    expect(body).toHaveLength(595);
    expect(result.prompt).toBe(`${body} --ar 16:9 --raw`);
    expect(result.prompt.match(/--ar/g)).toHaveLength(1);
  });

  it.each([undefined, '4:3', 4])('defaults an invalid or missing aspect ratio to 16:9 (%s)', async (aspect_ratio) => {
    const fetchFn = mockFetch(producerResponse({ style: 'anime', prompt: 'a fox', aspect_ratio }));

    await expect(makeImage({ text: 'a fox' }, { apiKey: 'test-key', producerModel: 'producer', fetchFn })).resolves.toEqual({
      style: 'anime',
      prompt: 'a fox --niji --ar 16:9',
    });
  });

  it('passes through 9:16, collapses newlines, sanitizes backticks, and makes one producer request', async () => {
    const fetchFn = mockFetch(
      producerResponse({ style: 'pseudoreal', prompt: 'a `glass` fox\nunder moonlight', aspect_ratio: '9:16' }),
    );

    const result = await makeImage(
      { text: 'vertical fox' },
      { apiKey: 'test-key', producerModel: 'openrouter/example/model', fetchFn },
    );

    expect(result).toEqual({
      style: 'pseudoreal',
      prompt: 'a ˋglassˋ fox under moonlight --ar 9:16 --raw',
    });
    expect(producerUserMessage(fetchFn)).toBe('vertical fox');
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith(
      'https://openrouter.ai/api/v1/chat/completions',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"model":"example/model"'),
      }),
    );
  });

  it('throws on producer HTTP errors and invalid JSON', async () => {
    const httpErrorFetch = mockFetch(new Response('unavailable', { status: 502 }));
    await expect(
      makeImage({ text: 'a fox' }, { apiKey: 'test-key', producerModel: 'producer', fetchFn: httpErrorFetch }),
    ).rejects.toThrow('OpenRouter image producer HTTP 502');

    const invalidJsonFetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response('not-json', { status: 200 }),
    ) as unknown as typeof fetch;
    await expect(
      makeImage({ text: 'a fox' }, { apiKey: 'test-key', producerModel: 'producer', fetchFn: invalidJsonFetch }),
    ).rejects.toThrow('OpenRouter image producer returned invalid JSON');
  });
});

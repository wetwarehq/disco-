import { describe, expect, it, vi } from 'vitest';
import { makeImages, midjourneyFlags, type ImageInput, type ImageOpts } from '../src/tools/image.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Runs a 2-option set whose first option is the prompt under test. */
async function makeImage(input: ImageInput, opts: Omit<ImageOpts, 'count'>) {
  const { style, options } = await makeImages(input, { ...opts, count: 2 });
  return { style, prompt: options.find((option) => option.label === 'first')!.prompt };
}

function producerResponse({ prompt, ...value }: { prompt: unknown; [key: string]: unknown }, status = 200): Response {
  const options = [
    { label: 'first', prompt },
    { label: 'second', prompt: 'something else' },
  ];
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ ...value, options }) } }],
    }),
    { status },
  );
}

function mockFetch(response: Response) {
  return vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/images/models')) return new Response('{}');
    if (url.endsWith('/images')) return Response.json({ data: [{ b64_json: PNG.toString('base64') }] });
    return response;
  });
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

  it('falls back to photoreal when the producer returns pseudoreal', async () => {
    const fetchFn = mockFetch(producerResponse({ style: 'pseudoreal', prompt: 'a floating apple', aspect_ratio: '3:2' }));
    await expect(
      makeImage({ text: 'a floating apple' }, {
        apiKey: 'test-key',
        producerModel: 'producer',
        fetchFn,
      }),
    ).resolves.toEqual({ style: 'photoreal', prompt: 'a floating apple --ar 3:2 --raw' });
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
      producerResponse({ style: 'photoreal', prompt: 'a `glass` fox\nunder moonlight', aspect_ratio: '9:16' }),
    );

    const result = await makeImage(
      { text: 'vertical fox' },
      { apiKey: 'test-key', producerModel: 'openrouter/example/model', fetchFn },
    );

    expect(result).toEqual({
      style: 'photoreal',
      prompt: 'a ˋglassˋ fox under moonlight --ar 9:16 --raw',
    });
    expect(producerUserMessage(fetchFn)).toBe('vertical fox');
    expect(fetchFn.mock.calls.filter(([url]) => String(url).endsWith('/chat/completions'))).toHaveLength(1);
    expect(fetchFn).toHaveBeenCalledWith(
      'https://openrouter.ai/api/v1/chat/completions',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"model":"example/model"'),
      }),
    );
  });

  it('renders 4 options at the chosen aspect ratio and retries failures once', async () => {
    let renders = 0;
    const ratios = new Set<unknown>();
    const flaked = new Set<string>();
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/images/models')) return new Response('{}');
      if (url.endsWith('/images')) {
        ratios.add(JSON.parse(String(init?.body)).aspect_ratio);
        renders += 1;
        const { prompt } = JSON.parse(String(init?.body));
        return prompt.endsWith('fox a') || (prompt.endsWith('fox b') && !flaked.has(prompt) && flaked.add(prompt))
          ? new Response('{}', { status: 500 })
          : Response.json({ data: [{ b64_json: PNG.toString('base64') }] });
      }
      const options = ['a', 'b', 'c', 'd'].map((name) => ({ label: name, prompt: `fox ${name}` }));
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ style: 'anime', aspect_ratio: '9:16', options }) } }],
      });
    });
    const result = await makeImages({ text: 'a fox' }, { apiKey: 'k', producerModel: 'p', count: 4, fetchFn });
    expect(renders).toBe(6);
    expect([...ratios]).toEqual(['9:16']);
    expect(result.options).toHaveLength(3);
    for (const option of result.options) {
      expect(option.prompt).toBe(`fox ${option.label} --niji --ar 9:16`);
      expect(option.contentType).toBe('image/png');
    }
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

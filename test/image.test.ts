import { describe, expect, it } from 'vitest';
import type { Fetch } from '../src/context/github.js';
import type { ImageModels } from '../src/fleet/config.js';
import type { OpenArtRun, OpenArtRunResult } from '../src/tools/openart.js';
import { makeImage, renderImagePrompt } from '../src/tools/image.js';

const models: ImageModels = {
  photoreal: 'openart/muse-image-2',
  pseudoreal: 'openart/wan2-7-image',
  anime: 'openart/kling-image-4',
};

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

function stubFetch(responses: Response[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchFn: Fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    const response = responses.shift();
    if (!response) throw new Error('unexpected fetch call');
    return response;
  };
  return { calls, fetchFn };
}

function stubRun(results: OpenArtRunResult[]) {
  const calls: { args: string[]; env: NodeJS.ProcessEnv; signal?: AbortSignal }[] = [];
  const run: OpenArtRun = async (_bin, args, env, signal) => {
    calls.push({ args, env, signal });
    const result = results.shift();
    if (!result) throw new Error('unexpected OpenArt invocation');
    return result;
  };
  return { calls, run };
}

describe('makeImage', () => {
  it('does not try additional OpenArt models after cancellation', async () => {
    const controller = new AbortController();
    const { calls: openArtCalls, run } = stubRun([
      { code: 0, stdout: '{"id":"job-1"}', stderr: '' },
    ]);
    const abortingRun: OpenArtRun = async (bin, args, env, signal) => {
      if (controller.signal.aborted) throw new Error('aborted');
      const result = await run(bin, args, env, signal);
      if (args[0] === 'generate') {
        controller.abort();
      }
      return result;
    };
    const { calls: fetchCalls, fetchFn } = stubFetch([
      jsonResponse({
        choices: [{ message: { content: '{"style":"pseudoreal","prompt":"A glass forest."}' } }],
      }),
    ]);
    await expect(
      makeImage(
        { text: 'glass forest', style: 'pseudoreal' },
        {
          apiKey: 'openrouter-test-key',
          producerModel: 'openrouter/~anthropic/claude-opus-latest',
          models: { ...models, pseudoreal: ['openart/wan2-7-image', 'openart/muse-image-2'] },
          openartToken: 'openart-token',
          openartCredentialsPath: '/missing/credentials.json',
          fetchFn,
          run: abortingRun,
          signal: controller.signal,
        },
      ),
    ).rejects.toThrow('aborted');
    expect(fetchCalls).toHaveLength(1);
    expect(openArtCalls).toHaveLength(1);
  });

  it('uses the image producer prompt and runs OpenArt submit, wait, and download', async () => {
    const { calls: openArtCalls, run } = stubRun([
      { code: 0, stdout: '{"historyId":"image-job-1"}', stderr: '' },
      { code: 0, stdout: '{"result":{"image":"https://cdn.openart.ai/generated/result.png"}}', stderr: '' },
    ]);
    const { calls: fetchCalls, fetchFn } = stubFetch([
      jsonResponse({
        choices: [
          {
            message: {
              content: '```json\n{"style":"anime","prompt":"A silver fox under falling stars.","aspect_ratio":"1:1"}\n```',
            },
          },
        ],
      }),
      new Response(Buffer.from('image-data')),
    ]);
    const result = await makeImage(
      { text: 'a fox under stars' },
      {
        apiKey: 'openrouter-test-key',
        producerModel: 'openrouter/~anthropic/claude-opus-latest',
        models,
        openartToken: 'openart-token',
        openartCredentialsPath: '/missing/credentials.json',
        openartBin: '/opt/openart',
        fetchFn,
        run,
      },
    );
    const producerBody = JSON.parse(String(fetchCalls[0]!.init?.body));

    expect(producerBody.messages[0].content).toContain('short image');
    expect(producerBody.messages[0].content).not.toContain('camera movement');
    expect(producerBody.messages[0].content).not.toContain('duration');
    expect(openArtCalls.map((call) => call.args)).toEqual([
      [
        'generate',
        'image',
        'A silver fox under falling stars.',
        '--model',
        'kling-image-4',
        '--async',
        '--json',
        '--no-input',
        '--quiet',
      ],
      ['creation', 'wait', 'image-job-1', '--json', '--timeout', '15m', '--no-input', '--quiet'],
    ]);
    expect(openArtCalls.every((call) => call.env.OPENART_TOKEN === 'openart-token')).toBe(true);
    expect(fetchCalls[1]!.url).toBe('https://cdn.openart.ai/generated/result.png');
    expect((fetchCalls[1]!.init?.headers as Record<string, string> | undefined)?.authorization).toBeUndefined();
    expect(result).toMatchObject({
      style: 'anime',
      prompt: 'A silver fox under falling stars.',
      model: 'openart/kling-image-4',
      extension: 'png',
      bytes: Buffer.from('image-data'),
    });
  });

  it('honors a selected style and tries configured OpenArt image models in order', async () => {
    const { calls, run } = stubRun([
      { code: 1, stdout: '', stderr: 'model busy' },
      { code: 0, stdout: '"job-2"', stderr: '' },
      { code: 0, stdout: '{"url":"https://cdn.openart.ai/result.webp"}', stderr: '' },
    ]);
    const { fetchFn } = stubFetch([
      jsonResponse({
        choices: [{ message: { content: '{"style":"photoreal","prompt":"A blue glass flower."}' } }],
      }),
      new Response(Buffer.from('image-data')),
    ]);
    const result = await makeImage(
      { text: 'a blue glass flower', style: 'pseudoreal' },
      {
        apiKey: 'openrouter-test-key',
        producerModel: 'openrouter/~anthropic/claude-opus-latest',
        models: { ...models, pseudoreal: ['openart/wan2-7-image', 'openart/muse-image-2'] },
        openartToken: 'openart-token',
        openartCredentialsPath: '/missing/credentials.json',
        fetchFn,
        run,
      },
    );
    expect(calls[0]!.args).toContain('wan2-7-image');
    expect(calls[1]!.args).toContain('muse-image-2');
    expect(result.style).toBe('pseudoreal');
    expect(result.model).toBe('openart/muse-image-2');
  });
});

describe('renderImagePrompt', () => {
  const imageData = (mimeType = 'image/png') =>
    `data:${mimeType};base64,${Buffer.from('rendered-image').toString('base64')}`;

  it('tries image preferences in order and strips Midjourney flags before rendering', async () => {
    const { calls: openArtCalls, run } = stubRun([{ code: 1, stdout: '', stderr: 'model busy' }]);
    const { calls, fetchFn } = stubFetch([
      jsonResponse({
        choices: [{ message: { images: [{ image_url: { url: imageData() } }] } }],
      }),
    ]);

    const result = await renderImagePrompt(
      'cinematic film still, a marble in flight --ar 239:100 --style raw',
      ['openart/muse-image-2', 'openrouter/google/gemini-3.1-flash-image'],
      {
        apiKey: 'openrouter-test-key',
        openartToken: 'openart-token',
        openartCredentialsPath: '/missing/credentials.json',
        fetchFn,
        run,
      },
    );
    const request = JSON.parse(String(calls[0]!.init?.body));

    expect(openArtCalls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(request).toMatchObject({
      model: 'google/gemini-3.1-flash-image',
      messages: [{ role: 'user', content: 'cinematic film still, a marble in flight' }],
      modalities: ['image', 'text'],
    });
    expect((calls[0]!.init?.headers as Record<string, string>).authorization).toBe(
      'Bearer openrouter-test-key',
    );
    expect(result).toMatchObject({
      model: 'openrouter/google/gemini-3.1-flash-image',
      extension: 'png',
      mimeType: 'image/png',
      bytes: Buffer.from('rendered-image'),
    });
  });

  it('strips only recognized trailing Midjourney parameters', async () => {
    const image = () =>
      jsonResponse({
        choices: [{ message: { images: [{ image_url: { url: imageData() } }] } }],
      });
    const { calls, fetchFn } = stubFetch([image(), image(), image(), image(), image()]);
    const prompts = [
      'a terminal showing git log --oneline',
      'cinematic frame of a marble --ar 2:3 --niji 6',
      'a terminal showing git log --oneline --ar 16:9',
      'a lighthouse at dusk --no text, logos --ar 2:3',
      'a portrait --sref https://a.example/x.png https://b.example/y.png --v 7',
    ];

    for (const prompt of prompts) {
      await renderImagePrompt(prompt, 'openrouter/google/gemini-3.1-flash-image', {
        apiKey: 'openrouter-test-key',
        fetchFn,
      });
    }

    const renderedPrompts = calls.map(
      (call) => JSON.parse(String(call.init?.body)).messages[0].content as string,
    );
    expect(renderedPrompts).toEqual([
      'a terminal showing git log --oneline',
      'cinematic frame of a marble',
      'a terminal showing git log --oneline',
      'a lighthouse at dusk',
      'a portrait',
    ]);
  });

  it('skips OpenArt preferences when credentials are unavailable', async () => {
    const { calls: openArtCalls, run } = stubRun([]);
    const { calls, fetchFn } = stubFetch([
      jsonResponse({
        choices: [{ message: { images: [{ image_url: { url: imageData('image/jpeg') } }] } }],
      }),
    ]);

    const result = await renderImagePrompt(
      'a glass marble',
      ['openart/muse-image-2', 'openrouter/google/gemini-3-pro-image'],
      { apiKey: 'openrouter-test-key', openartCredentialsPath: '/missing/credentials.json', fetchFn, run },
    );

    expect(openArtCalls).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(result.extension).toBe('jpg');
    expect(result.mimeType).toBe('image/jpeg');
  });

  it('uses the same OpenRouter fallback for makeImage when OpenArt credentials are absent', async () => {
    const { calls: openArtCalls, run } = stubRun([]);
    const { calls, fetchFn } = stubFetch([
      jsonResponse({
        choices: [{ message: { content: '{"style":"pseudoreal","prompt":"A marble in flight."}' } }],
      }),
      jsonResponse({
        choices: [{ message: { images: [{ image_url: { url: imageData() } }] } }],
      }),
    ]);

    const result = await makeImage(
      { text: 'a marble in flight', style: 'pseudoreal' },
      {
        apiKey: 'openrouter-test-key',
        producerModel: 'openrouter/~anthropic/claude-opus-latest',
        models: {
          ...models,
          pseudoreal: ['openart/wan2-7-image', 'openrouter/google/gemini-3.1-flash-image'],
        },
        openartCredentialsPath: '/missing/credentials.json',
        fetchFn,
        run,
      },
    );

    expect(result.model).toBe('openrouter/google/gemini-3.1-flash-image');
    expect(result.bytes).toEqual(Buffer.from('rendered-image'));
    expect(calls).toHaveLength(2);
    expect(openArtCalls).toHaveLength(0);
  });

  it('throws the last provider error when every preference fails', async () => {
    const { run } = stubRun([{ code: 1, stdout: '', stderr: 'OpenArt unavailable' }]);
    const { fetchFn } = stubFetch([new Response('unavailable', { status: 502 })]);

    await expect(
      renderImagePrompt(
        'a marble in flight',
        ['openart/muse-image-2', 'openrouter/google/gemini-3.1-flash-image'],
        {
          apiKey: 'openrouter-test-key',
          openartToken: 'openart-token',
          openartCredentialsPath: '/missing/credentials.json',
          fetchFn,
          run,
        },
      ),
    ).rejects.toThrow('OpenRouter image render HTTP 502');
  });
});

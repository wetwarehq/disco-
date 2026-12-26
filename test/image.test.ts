import { describe, expect, it } from 'vitest';
import type { Fetch } from '../src/context/github.js';
import type { ImageModels } from '../src/fleet/config.js';
import type { OpenArtRun, OpenArtRunResult } from '../src/tools/openart.js';
import { makeImage } from '../src/tools/image.js';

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

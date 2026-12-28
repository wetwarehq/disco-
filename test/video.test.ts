import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Fetch } from '../src/context/github.js';
import type { VideoModels } from '../src/fleet/config.js';
import type { OpenArtRun, OpenArtRunResult } from '../src/tools/openart.js';
import { generateOpenArt, hasOpenArtCredentials } from '../src/tools/openart.js';
import { createLimiter } from '../src/taste/options.js';
import { makeVideo, makeVideos, type VideoOpts } from '../src/tools/video.js';

const models: VideoModels = {
  producer: 'openrouter/~anthropic/claude-opus-latest',
  photoreal: ['openart/muse-video-2', 'openrouter/meta/muse-video-2'],
  pseudoreal: ['openart/happywan', 'openrouter/alibaba/happywan'],
  anime: ['openart/kling-4-5-preview', 'kling/kling-4.5-preview'],
};

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const producerResponse = (content: string): Response =>
  jsonResponse({ choices: [{ message: { content } }] });

function stubFetch(responses: (Response | Error)[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchFn: Fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    if (!next) throw new Error('unexpected fetch call');
    return next;
  };
  return { calls, fetchFn };
}

function opts(fetchFn: Fetch, extra: Partial<VideoOpts> = {}): VideoOpts {
  return {
    apiKey: 'openrouter-test-key',
    klingApiKey: 'kling-test-key',
    models,
    fetchFn,
    openartCredentialsPath: '/missing/openart/credentials.json',
    ...extra,
  };
}

function stubRun(results: OpenArtRunResult[]) {
  const calls: { bin: string; args: string[]; env: NodeJS.ProcessEnv; signal?: AbortSignal }[] = [];
  const run: OpenArtRun = async (bin, args, env, signal) => {
    calls.push({ bin, args, env, signal });
    const result = results.shift();
    if (!result) throw new Error('unexpected OpenArt invocation');
    return result;
  };
  return { calls, run };
}

describe('makeVideo producer', () => {
  it('parses fenced JSON, honors the requested style, clamps duration, and defaults invalid aspect ratio', async () => {
    const { calls, fetchFn } = stubFetch([
      producerResponse('```json\n{"style":"anime","prompt":"A cyclist rides through a rainy city at night.","duration":30,"aspect_ratio":"4:3"}\n```'),
      jsonResponse({
        status: 'completed',
        unsigned_urls: ['https://openrouter.ai/api/v1/videos/v1/content'],
      }),
      new Response(Buffer.from('mp4-bytes')),
    ]);
    const result = await makeVideo(
      { text: 'a cyclist in the rain', style: 'photoreal' },
      opts(fetchFn),
    );
    const producerBody = JSON.parse(String(calls[0]!.init?.body));
    const videoBody = JSON.parse(String(calls[1]!.init?.body));

    expect(producerBody.model).toBe('~anthropic/claude-opus-latest');
    expect(producerBody.temperature).toBe(0.2);
    expect(producerBody.messages[1].content).toBe('a cyclist in the rain\n\nStyle: photoreal.');
    expect(producerBody.messages[0].content).toBe(
      'You are the producer of a short video. Pick its style: photoreal (looks like real camera footage), pseudoreal (looks like real camera footage, but one impossible event happens in it and the shot treats it as ordinary: real lenses, light, physics and textures; never CGI, 3D render, painterly or game-like), or anime (2D anime or cartoon). If the user names a style, keep it. Write one prompt for the video model covering subject, action, setting, camera movement, lighting and mood, in at most 600 characters, present tense, with no meta text. Pick duration in seconds from 4 to 10 (default 5) and aspect_ratio from 16:9, 9:16 or 1:1 (default 16:9; 9:16 when the user asks for vertical, portrait or phone). Reply with only JSON: {"style":"...","prompt":"...","duration":5,"aspect_ratio":"16:9"}',
    );
    expect(videoBody).toEqual({
      model: 'meta/muse-video-2',
      prompt: 'A cyclist rides through a rainy city at night.',
      duration: 10,
      resolution: '720p',
      aspect_ratio: '16:9',
    });
    expect(result).toMatchObject({
      style: 'photoreal',
      prompt: 'A cyclist rides through a rainy city at night.',
      model: 'openrouter/meta/muse-video-2',
      duration: 10,
      bytes: Buffer.from('mp4-bytes'),
    });
  });

  it('falls back to photoreal and clamps low producer durations', async () => {
    const { calls, fetchFn } = stubFetch([
      producerResponse('{"style":"cinematic","prompt":"A quiet mountain sunrise.","duration":1,"aspect_ratio":"wide"}'),
      jsonResponse({
        status: 'completed',
        unsigned_urls: ['https://openrouter.ai/api/v1/videos/v2/content'],
      }),
      new Response(Buffer.from('video')),
    ]);
    const result = await makeVideo({ text: 'mountain sunrise' }, opts(fetchFn));
    const producerBody = JSON.parse(String(calls[0]!.init?.body));
    const body = JSON.parse(String(calls[1]!.init?.body));
    expect(producerBody).not.toHaveProperty('temperature');
    expect(producerBody.messages[1].content).toBe('mountain sunrise');
    expect(result.style).toBe('photoreal');
    expect(body.duration).toBe(4);
    expect(body.aspect_ratio).toBe('16:9');
  });

  it('caps a long producer prompt at a word boundary', async () => {
    const longPrompt = 'word '.repeat(150);
    const { fetchFn } = stubFetch([
      producerResponse(JSON.stringify({ style: 'photoreal', prompt: longPrompt, duration: 5, aspect_ratio: '16:9' })),
      jsonResponse({
        status: 'completed',
        unsigned_urls: ['https://openrouter.ai/api/v1/videos/v5/content'],
      }),
      new Response(Buffer.from('video')),
    ]);
    const result = await makeVideo({ text: 'long prompt subject' }, opts(fetchFn));

    expect(result.prompt.length).toBeLessThanOrEqual(600);
    expect(result.prompt.endsWith('word')).toBe(true);
  });

  it('accepts a duration override for provider-specific smoke checks', async () => {
    const { calls, fetchFn } = stubFetch([
      producerResponse('{"style":"pseudoreal","prompt":"A child runs through a garden.","duration":6,"aspect_ratio":"1:1"}'),
      jsonResponse({
        status: 'completed',
        unsigned_urls: ['https://openrouter.ai/api/v1/videos/v3/content'],
      }),
      new Response(Buffer.from('video')),
    ]);
    const result = await makeVideo(
      { text: 'a child in a garden', style: 'pseudoreal' },
      opts(fetchFn, { resolution: '480p', duration: 2 }),
    );
    const producerBody = JSON.parse(String(calls[0]!.init?.body));
    const body = JSON.parse(String(calls[1]!.init?.body));
    expect(producerBody.temperature).toBe(1);
    expect(producerBody.messages[1].content).toBe('a child in a garden\n\nStyle: pseudoreal.');
    expect(body).toMatchObject({ model: 'alibaba/happywan', duration: 2, resolution: '480p', aspect_ratio: '1:1' });
    expect(result.model).toBe('openrouter/alibaba/happywan');
  });
});

describe('makeVideo OpenRouter provider', () => {
  it('submits, polls, and downloads only from an OpenRouter video URL', async () => {
    const { calls, fetchFn } = stubFetch([
      producerResponse('{"style":"pseudoreal","prompt":"A painted fox leaps over a stream.","duration":5,"aspect_ratio":"9:16"}'),
      jsonResponse({
        id: 'video-1',
        polling_url: 'https://openrouter.ai/api/v1/videos/video-1',
        status: 'queued',
      }),
      jsonResponse({
        status: 'completed',
        unsigned_urls: ['https://openrouter.ai/api/v1/videos/video-1/content'],
      }),
      new Response(Buffer.from('openrouter-mp4')),
    ]);
    const result = await makeVideo(
      { text: 'a painted fox' },
      opts(fetchFn, { resolution: '720p', pollIntervalMs: 0 }),
    );
    const submitBody = JSON.parse(String(calls[1]!.init?.body));

    expect(calls[1]!.url).toBe('https://openrouter.ai/api/v1/videos');
    expect(submitBody).toMatchObject({
      model: 'alibaba/happywan',
      prompt: 'A painted fox leaps over a stream.',
      duration: 5,
      resolution: '720p',
      aspect_ratio: '9:16',
    });
    expect(calls[2]!.url).toBe('https://openrouter.ai/api/v1/videos/video-1');
    expect(calls[3]!.url).toBe('https://openrouter.ai/api/v1/videos/video-1/content');
    for (const call of calls.slice(1)) {
      expect((call.init?.headers as Record<string, string>).authorization).toBe('Bearer openrouter-test-key');
      expect(call.init?.redirect).toBe('error');
    }
    expect(result.bytes).toEqual(Buffer.from('openrouter-mp4'));
  });

  it('refuses an external polling URL without sending the API key', async () => {
    const { calls, fetchFn } = stubFetch([
      producerResponse('{"style":"photoreal","prompt":"A quiet forest.","duration":5,"aspect_ratio":"16:9"}'),
      jsonResponse({ polling_url: 'https://example.test/task', status: 'queued' }),
    ]);
    await expect(makeVideo({ text: 'forest' }, opts(fetchFn))).rejects.toThrow(
      'OpenRouter video polling URL refused',
    );
    expect(calls).toHaveLength(2);
  });

  it('throws when OpenRouter reports a failed video', async () => {
    const { fetchFn } = stubFetch([
      producerResponse('{"style":"photoreal","prompt":"A quiet forest.","duration":5,"aspect_ratio":"16:9"}'),
      jsonResponse({ status: 'failed', error: 'provider rejected the prompt' }),
    ]);
    await expect(makeVideo({ text: 'forest' }, opts(fetchFn))).rejects.toThrow(
      'OpenRouter video failed: provider rejected the prompt',
    );
  });

  it('honors the overall polling timeout', async () => {
    const { fetchFn } = stubFetch([
      producerResponse('{"style":"photoreal","prompt":"A quiet forest.","duration":5,"aspect_ratio":"16:9"}'),
      jsonResponse({
        polling_url: 'https://openrouter.ai/api/v1/videos/video-4',
        status: 'processing',
      }),
    ]);
    await expect(
      makeVideo({ text: 'forest' }, opts(fetchFn, { timeoutMs: 1, pollIntervalMs: 10 })),
    ).rejects.toThrow('video generation timed out');
  });
});

describe('OpenArt CLI provider', () => {
  it('uses OPENART_HOME for OAuth credentials and the child HOME', async () => {
    const root = mkdtempSync(join(tmpdir(), 'disco-openart-home-'));
    try {
      const oauthHome = join(root, 'oauth');
      mkdirSync(join(oauthHome, '.openart'), { recursive: true });
      writeFileSync(join(oauthHome, '.openart', 'cli-credentials.json'), '{}');
      expect(hasOpenArtCredentials({ openartHome: oauthHome })).toBe(true);
      expect(hasOpenArtCredentials({ openartHome: join(root, 'missing') })).toBe(false);

      const openartHome = join(root, 'runtime');
      const { calls, run } = stubRun([
        { code: 0, stdout: '{"id":"job-1"}', stderr: '' },
        { code: 0, stdout: '{"url":"https://cdn.openart.ai/test.png"}', stderr: '' },
      ]);
      const { fetchFn } = stubFetch([new Response(Buffer.from('image'))]);
      await generateOpenArt(
        { media: 'image', model: 'openart/muse-image-2', prompt: 'a blue bird' },
        { openartHome, openartToken: 'openart-test-token', run, fetchFn },
      );

      expect(existsSync(openartHome)).toBe(true);
      expect(calls.map((call) => call.env.HOME)).toEqual([openartHome, openartHome]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not try fallback providers after cancellation', async () => {
    const controller = new AbortController();
    const { calls, fetchFn } = stubFetch([
      producerResponse('{"style":"photoreal","prompt":"A quiet forest.","duration":5,"aspect_ratio":"16:9"}'),
    ]);
    const run: OpenArtRun = async () => {
      controller.abort();
      throw new Error('cancelled');
    };
    await expect(
      makeVideo(
        { text: 'forest' },
        opts(fetchFn, {
          signal: controller.signal,
          openartToken: 'openart-test-token',
          run,
        }),
      ),
    ).rejects.toThrow('cancelled');
    expect(calls).toHaveLength(1);
  });

  it('submits, waits, prefers a video result URL, and downloads without credentials', async () => {
    const { calls, run } = stubRun([
      { code: 0, stdout: '{"data":{"id":"history-1"}}', stderr: '' },
      {
        code: 0,
        stdout:
          '{"data":{"preview":"https://cdn.openart.ai/preview.jpg","result":"https://cdn.openart.ai/final.mp4?token=short"}}',
        stderr: '',
      },
    ]);
    const { calls: fetchCalls, fetchFn } = stubFetch([
      producerResponse('{"style":"photoreal","prompt":"A red fox crosses the snow.","duration":5,"aspect_ratio":"16:9"}'),
      new Response(Buffer.from('openart-video')),
    ]);
    const result = await makeVideo(
      { text: 'a fox in snow' },
      opts(fetchFn, {
        models: { ...models, photoreal: 'openart/muse-video-2' },
        openartToken: 'openart-secret',
        openartBin: '/opt/openart',
        run,
      }),
    );

    expect(calls.map((call) => call.args)).toEqual([
      [
        'generate',
        'video',
        'A red fox crosses the snow.',
        '--model',
        'muse-video-2',
        '--duration',
        '5',
        '--aspect-ratio',
        '16:9',
        '--async',
        '--json',
        '--no-input',
        '--quiet',
      ],
      ['creation', 'wait', 'history-1', '--json', '--timeout', '15m', '--no-input', '--quiet'],
    ]);
    expect(calls.every((call) => call.env.OPENART_TOKEN === 'openart-secret')).toBe(true);
    expect(calls.every((call) => !Object.hasOwn(call.env, 'OPENROUTER_API_KEY'))).toBe(true);
    expect(fetchCalls[1]!.url).toBe('https://cdn.openart.ai/final.mp4?token=short');
    expect(fetchCalls[1]!.init?.redirect).toBe('error');
    expect((fetchCalls[1]!.init?.headers as Record<string, string> | undefined)?.authorization).toBeUndefined();
    expect(result.model).toBe('openart/muse-video-2');
    expect(result.bytes).toEqual(Buffer.from('openart-video'));
  });

  it('adds 1080p only for OpenArt Kling models', async () => {
    const { calls, run } = stubRun([
      { code: 0, stdout: '{"id":"kling-video-job"}', stderr: '' },
      { code: 0, stdout: '{"url":"https://cdn.openart.ai/result.mp4"}', stderr: '' },
    ]);
    const { fetchFn } = stubFetch([
      producerResponse('{"style":"anime","prompt":"A moonlit fox leaps.","duration":5,"aspect_ratio":"16:9"}'),
      new Response(Buffer.from('openart-video')),
    ]);
    await makeVideo(
      { text: 'a moonlit fox' },
      opts(fetchFn, {
        models: { ...models, anime: 'openart/kling-4-5-preview' },
        openartToken: 'openart-test-token',
        run,
      }),
    );
    expect(calls[0]!.args).toContain('--resolution');
    expect(calls[0]!.args).toContain('1080p');
  });

  it.each([
    ['top-level id', '{"id":"history-id"}', 'history-id'],
    ['top-level historyId', '{"historyId":"history-id"}', 'history-id'],
    ['nested data.id', '{"data":{"id":"history-id"}}', 'history-id'],
    ['bare id', 'history-id', 'history-id'],
  ])('accepts %s submit response shapes', async (_label, submitOutput, id) => {
    const { run, calls } = stubRun([
      { code: 0, stdout: submitOutput, stderr: '' },
      { code: 0, stdout: '{"output":"https://cdn.openart.ai/result.webp"}', stderr: '' },
    ]);
    const { fetchFn } = stubFetch([new Response(Buffer.from('image'))]);
    await generateOpenArt(
      { media: 'image', model: 'openart/kling-image-4', prompt: 'a blue bird' },
      {
        openartToken: 'openart-test-token',
        openartCredentialsPath: '/missing/openart/credentials.json',
        run,
        fetchFn,
      },
    );
    expect(calls[1]!.args).toContain(id);
  });

  it('skips OpenArt without credentials and falls back to OpenRouter', async () => {
    const { run, calls: openArtCalls } = stubRun([]);
    const { fetchFn } = stubFetch([
      producerResponse('{"style":"photoreal","prompt":"A fox walks through snow.","duration":5,"aspect_ratio":"16:9"}'),
      jsonResponse({ status: 'completed', unsigned_urls: ['https://openrouter.ai/api/v1/videos/fallback/content'] }),
      new Response(Buffer.from('fallback-video')),
    ]);
    const result = await makeVideo(
      { text: 'a fox in snow' },
      opts(fetchFn, { run, openartCredentialsPath: '/missing/openart/credentials.json' }),
    );
    expect(openArtCalls).toHaveLength(0);
    expect(result.model).toBe('openrouter/meta/muse-video-2');
  });

  it('falls back after an OpenArt provider error and throws the last provider error if all fail', async () => {
    const { run } = stubRun([{ code: 1, stdout: '', stderr: 'insufficient credits' }]);
    const { fetchFn } = stubFetch([
      producerResponse('{"style":"photoreal","prompt":"A fox walks through snow.","duration":5,"aspect_ratio":"16:9"}'),
      jsonResponse({ status: 'failed', error: 'fallback denied' }),
    ]);
    await expect(
      makeVideo(
        { text: 'a fox in snow' },
        opts(fetchFn, { run, openartToken: 'openart-test-token' }),
      ),
    ).rejects.toThrow('OpenRouter video failed: fallback denied');
  });

  it('falls back from OpenArt to the configured Kling provider in order', async () => {
    const { run } = stubRun([{ code: 1, stdout: '', stderr: 'OpenArt rate limit' }]);
    const { calls, fetchFn } = stubFetch([
      producerResponse('{"style":"anime","prompt":"A fox watches the moon.","duration":5,"aspect_ratio":"16:9"}'),
      jsonResponse({ code: 0, data: { task_id: 'kling-fallback' } }),
      jsonResponse({
        code: 0,
        data: [{ task_status: 'succeed', task_result: { videos: [{ url: 'https://cdn.example.test/video.mp4' }] } }],
      }),
      new Response(Buffer.from('kling-fallback-video')),
    ]);
    const result = await makeVideo(
      { text: 'a fox watching the moon' },
      opts(fetchFn, { run, openartToken: 'openart-test-token', pollIntervalMs: 0 }),
    );
    expect(calls[1]!.url).toBe('https://api-singapore.klingai.com/text-to-video/kling-4.5-preview');
    expect(result.model).toBe('kling/kling-4.5-preview');
    expect(result.bytes).toEqual(Buffer.from('kling-fallback-video'));
  });
});

describe('makeVideo Kling provider', () => {
  it('submits, polls, and downloads a Kling video', async () => {
    const { calls, fetchFn } = stubFetch([
      producerResponse('{"style":"anime","prompt":"A paper crane flies above a city.","duration":3,"aspect_ratio":"16:9"}'),
      jsonResponse({ code: 0, data: { task_id: 'task-123' } }),
      jsonResponse({
        code: 0,
        message: 'SUCCEED',
        data: [
          {
            task_id: 'task-123',
            task_status: 'succeed',
            task_result: { videos: [{ url: 'https://cdn.example.test/video.mp4' }] },
          },
        ],
      }),
      new Response(Buffer.from('kling-mp4')),
    ]);
    const result = await makeVideo(
      { text: 'paper crane over a city', style: 'anime' },
      opts(fetchFn, {
        resolution: '480p',
        pollIntervalMs: 0,
        models: { ...models, anime: 'kling/kling-4.6-test' },
      }),
    );
    const submitBody = JSON.parse(String(calls[1]!.init?.body));

    expect(calls[1]!.url).toBe('https://api-singapore.klingai.com/text-to-video/kling-4.6-test');
    expect(submitBody).toEqual({
      prompt: 'A paper crane flies above a city.',
      duration: 4,
      resolution: '480p',
      aspect_ratio: '16:9',
    });
    expect((calls[1]!.init?.headers as Record<string, string>).authorization).toBe('Bearer kling-test-key');
    expect(calls[2]!.url).toBe('https://api-singapore.klingai.com/tasks?task_ids=task-123');
    expect((calls[2]!.init?.headers as Record<string, string>).authorization).toBe('Bearer kling-test-key');
    expect((calls[3]!.init?.headers as Record<string, string>).authorization).toBeUndefined();
    expect(result).toMatchObject({
      style: 'anime',
      model: 'kling/kling-4.6-test',
      bytes: Buffer.from('kling-mp4'),
    });
  });

  it('rejects invalid configured Kling model names before submitting', async () => {
    const { calls, fetchFn } = stubFetch([
      producerResponse('{"style":"anime","prompt":"A paper crane flies.","duration":5,"aspect_ratio":"16:9"}'),
    ]);
    await expect(
      makeVideo(
        { text: 'paper crane', style: 'anime' },
        opts(fetchFn, { models: { ...models, anime: 'kling/kling/4.5-preview' } }),
      ),
    ).rejects.toThrow('invalid Kling model name "kling/4.5-preview"');
    expect(calls).toHaveLength(1);
  });

  it('throws when a Kling task fails', async () => {
    const { fetchFn } = stubFetch([
      producerResponse('{"style":"anime","prompt":"A paper crane flies.","duration":5,"aspect_ratio":"16:9"}'),
      jsonResponse({ code: 0, data: { task_id: 'task-456' } }),
      jsonResponse({
        code: 0,
        data: [{ task_id: 'task-456', task_status: 'failed', task_status_msg: 'generation rejected' }],
      }),
    ]);
    await expect(
      makeVideo({ text: 'paper crane', style: 'anime' }, opts(fetchFn, { pollIntervalMs: 0 })),
    ).rejects.toThrow('Kling video failed: generation rejected');
  });

  it('throws on a nonzero Kling response code', async () => {
    const { calls, fetchFn } = stubFetch([
      producerResponse('{"style":"anime","prompt":"A paper crane flies.","duration":5,"aspect_ratio":"16:9"}'),
      jsonResponse({ code: 1001, message: 'invalid request' }),
    ]);
    await expect(makeVideo({ text: 'paper crane', style: 'anime' }, opts(fetchFn))).rejects.toThrow(
      'Kling: invalid request',
    );
    const producerBody = JSON.parse(String(calls[0]!.init?.body));
    expect(producerBody).not.toHaveProperty('temperature');
    expect(producerBody.messages[1].content).toBe('paper crane\n\nStyle: anime.');
  });
});

describe('makeVideos', () => {
  const stories = ['escapes', 'returns', 'burns', 'multiplies'];
  function clipFetch(works: (model: string, prompt: string) => boolean) {
    const submitted: { model: string; prompt: string }[] = [];
    let producer = '';
    let active = 0;
    let peak = 0;
    const fetchFn: Fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/chat/completions')) {
        producer = JSON.parse(String(init?.body)).messages[0].content;
        const options = stories.map((label) => ({ label, prompt: `kite ${label}` }));
        return producerResponse(JSON.stringify({ style: 'photoreal', duration: 5, options }));
      }
      if (init?.method === 'POST') {
        const { model, prompt } = JSON.parse(String(init.body));
        submitted.push({ model, prompt });
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 2));
        if (!works(model, prompt)) {
          active -= 1;
          return jsonResponse({ error: 'nope' }, 500);
        }
        return jsonResponse({ status: 'completed', unsigned_urls: ['https://openrouter.ai/api/v1/videos/1/content'] });
      }
      active -= 1;
      return new Response('clip');
    };
    return { fetchFn, submitted, peak: () => peak, producer: () => producer };
  }
  const run = (fetchFn: Fetch, max = 4) =>
    makeVideos(
      { text: 'a kite' },
      {
        ...opts(fetchFn, { models: { ...models, photoreal: ['openrouter/a', 'openrouter/b'] } }),
        count: 4,
        limit: createLimiter(max),
      },
    );

  it('asks for different stories and renders them within the clip limit', async () => {
    const stub = clipFetch(() => true);
    const result = await run(stub.fetchFn, 2);
    expect(stub.producer()).toContain('Each one tells a different story');
    expect(result.options.map((option) => option.label).sort()).toEqual([...stories].sort());
    expect(stub.peak()).toBe(2);
    expect(new Set(stub.submitted.map((clip) => clip.model))).toEqual(new Set(['a']));
  });

  it('moves the whole set to the next model when fewer than 2 clips render', async () => {
    const stub = clipFetch((model, prompt) => model === 'b' || prompt.endsWith('burns'));
    const result = await run(stub.fetchFn);
    expect(result.model).toBe('openrouter/b');
    expect(result.options).toHaveLength(4);
  });

  it('returns a single clip when no model manages 2', async () => {
    const stub = clipFetch((model, prompt) => model === 'a' && prompt.endsWith('burns'));
    await expect(run(stub.fetchFn)).resolves.toMatchObject({ model: 'openrouter/a', options: [{ label: 'burns' }] });
  });
});

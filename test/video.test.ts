import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Fetch } from '../src/context/github.js';
import type { VideoModels } from '../src/fleet/config.js';
import type { OpenArtRun, OpenArtRunResult } from '../src/tools/openart.js';
import { generateOpenArt, hasOpenArtCredentials } from '../src/tools/openart.js';
import { makeVideo, resetVideoModelCatalog, type VideoOpts } from '../src/tools/video.js';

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

afterEach(() => resetVideoModelCatalog());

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
    expect(producerBody.messages[0].content).toBe(
      'You are the producer of a short video. Pick its style: photoreal (looks like real camera footage), pseudoreal (looks like real camera footage, but one impossible event happens in it and the shot treats it as ordinary: real lenses, light, physics and textures; never CGI, 3D render, painterly or game-like), or anime (2D anime or cartoon). If the user names a style, keep it. Write one prompt for the video model covering subject, action, setting, camera movement, lighting and mood, in at most 600 characters, present tense, with no meta text. Pick duration in seconds from 4 to 10 (default 5) and aspect_ratio from 16:9, 9:16 or 1:1 (default 16:9; 9:16 when the user asks for vertical, portrait or phone). Reply with only JSON: {"style":"...","prompt":"...","duration":5,"aspect_ratio":"16:9"}. When reference images or anchors are given, keep those characters, objects and environments recognisably the same, describe them concretely, and never mention references or images.',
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

  it('sends multimodal producer context and a first-frame image when the model supports it', async () => {
    const { calls, fetchFn } = stubFetch([
      producerResponse('{"style":"photoreal","prompt":"Animate the same character walking.","duration":5,"aspect_ratio":"16:9"}'),
      jsonResponse({
        data: [{
          id: 'meta/muse-video-2',
          supported_frame_images: ['first_frame'],
          input_modalities: [{ type: 'image' }],
        }],
      }),
      jsonResponse({ status: 'completed', unsigned_urls: ['https://openrouter.ai/api/v1/videos/ref/content'] }),
      new Response(Buffer.from('video')),
    ]);
    const result = await makeVideo(
      { text: 'Animate this person.', references: [{ dataUrl: 'data:image/png;base64,aW1n', name: 'character.png' }] },
      opts(fetchFn, { models: { ...models, photoreal: 'openrouter/meta/muse-video-2' } }),
    );

    const producerBody = JSON.parse(String(calls[0]!.init?.body));
    const producerContent = producerBody.messages[1].content;
    expect(producerContent[0].text).toContain('Reference anchors: keep the same character: character');
    expect(producerContent[0].text).not.toContain('Style:');
    expect(producerContent[1]).toMatchObject({ type: 'image_url', image_url: { url: 'data:image/png;base64,aW1n' } });
    const videoBody = JSON.parse(String(calls[2]!.init?.body));
    expect(videoBody.frame_images).toEqual([{
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,aW1n' },
      frame_type: 'first_frame',
    }]);
    expect(videoBody).not.toHaveProperty('input_references');
    expect(result.references).toMatchObject({ count: 1, mode: 'first_frame' });
    expect(result.references?.root).toMatch(/^[0-9a-f]{64}$/);
  });

  it('uses reference cues when the prompt is empty and references are text-only', async () => {
    const { calls, fetchFn } = stubFetch([
      producerResponse('{"style":"photoreal","prompt":"A red bridge stretches across a quiet river.","duration":5,"aspect_ratio":"16:9"}'),
      jsonResponse({ status: 'completed', unsigned_urls: ['https://openrouter.ai/api/v1/videos/text-reference/content'] }),
      new Response(Buffer.from('video')),
    ]);
    const result = await makeVideo(
      { text: '', references: [{ text: 'A quiet red bridge over a river.', role: 'environment' }] },
      opts(fetchFn),
    );

    const producerBody = JSON.parse(String(calls[0]!.init?.body));
    expect(producerBody.messages[1].content[0].text).toBe(
      'Bring the referenced scene to life.\n\nReference anchors: same setting: A quiet red bridge over a river',
    );
    expect(producerBody.messages[1].content[0].text).not.toContain('Style:');
    expect(result.references).toMatchObject({ count: 1, mode: 'text' });
  });

  it('uses input_references for image-capable models without first-frame support', async () => {
    const { calls, fetchFn } = stubFetch([
      producerResponse('{"style":"photoreal","prompt":"A character looks toward the camera.","duration":5,"aspect_ratio":"16:9"}'),
      jsonResponse({
        data: [{
          id: 'meta/muse-video-2',
          supported_frame_images: [],
          input_modalities: [{ type: 'image' }],
        }],
      }),
      jsonResponse({ status: 'completed', unsigned_urls: ['https://openrouter.ai/api/v1/videos/ref2/content'] }),
      new Response(Buffer.from('video')),
    ]);
    await makeVideo(
      { text: 'Keep this character.', references: [{ dataUrl: 'data:image/jpeg;base64,aW1n', name: 'face.jpg' }] },
      opts(fetchFn, { models: { ...models, photoreal: 'openrouter/meta/muse-video-2' } }),
    );
    const videoBody = JSON.parse(String(calls[2]!.init?.body));
    expect(videoBody.input_references).toEqual([{
      type: 'image_url',
      image_url: { url: 'data:image/jpeg;base64,aW1n' },
    }]);
    expect(videoBody).not.toHaveProperty('frame_images');
  });

  it('uses input_references when the model catalog lookup fails', async () => {
    const { calls, fetchFn } = stubFetch([
      producerResponse('{"style":"photoreal","prompt":"A figure moves across a room.","duration":5,"aspect_ratio":"16:9"}'),
      new Error('catalog unavailable'),
      jsonResponse({ status: 'completed', unsigned_urls: ['https://openrouter.ai/api/v1/videos/ref3/content'] }),
      new Response(Buffer.from('video')),
    ]);
    const result = await makeVideo(
      { text: 'Animate this.', references: [{ dataUrl: 'data:image/png;base64,aW1n', name: 'room.png' }] },
      opts(fetchFn, { models: { ...models, photoreal: 'openrouter/meta/muse-video-2' } }),
    );
    const videoBody = JSON.parse(String(calls[2]!.init?.body));
    expect(videoBody.input_references).toHaveLength(1);
    expect(result.references?.mode).toBe('input_references');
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
    const body = JSON.parse(String(calls[1]!.init?.body));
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
      producerResponse('{"style":"pseudoreal","prompt":"A child runs through a garden as the rain falls upward, filmed as ordinary footage.","duration":6,"aspect_ratio":"1:1"}'),
      jsonResponse({
        status: 'completed',
        unsigned_urls: ['https://openrouter.ai/api/v1/videos/v3/content'],
      }),
      new Response(Buffer.from('video')),
    ]);
    const result = await makeVideo(
      { text: 'a child in a garden' },
      opts(fetchFn, { resolution: '480p', duration: 2 }),
    );
    const body = JSON.parse(String(calls[1]!.init?.body));
    expect(body).toMatchObject({ model: 'alibaba/happywan', duration: 2, resolution: '480p', aspect_ratio: '1:1' });
    expect(result.model).toBe('openrouter/alibaba/happywan');
  });
});

describe('makeVideo OpenRouter provider', () => {
  it('submits, polls, and downloads only from an OpenRouter video URL', async () => {
    const { calls, fetchFn } = stubFetch([
      producerResponse(
        '{"style":"pseudoreal","prompt":"A fox leaps over a stream while its reflection walks the opposite direction, filmed as ordinary wildlife footage.","duration":5,"aspect_ratio":"9:16"}',
      ),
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
      { text: 'a fox with an impossible reflection', style: 'pseudoreal' },
      opts(fetchFn, { resolution: '720p', pollIntervalMs: 0 }),
    );
    const producerBody = JSON.parse(String(calls[0]!.init?.body));
    const submitBody = JSON.parse(String(calls[1]!.init?.body));

    expect(producerBody.messages[1].content).toBe(
      'a fox with an impossible reflection\n\nStyle: pseudoreal.',
    );
    expect(calls[1]!.url).toBe('https://openrouter.ai/api/v1/videos');
    expect(submitBody).toMatchObject({
      model: 'alibaba/happywan',
      prompt: 'A fox leaps over a stream while its reflection walks the opposite direction, filmed as ordinary wildlife footage.',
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

  it('downloads Discord CDN references for OpenArt image2video and deletes the staged image', async () => {
    const home = mkdtempSync(join(tmpdir(), 'disco-openart-reference-'));
    let stagedImage = '';
    const run: OpenArtRun = async (_bin, args) => {
      if (args[0] === 'generate') {
        const imageIndex = args.indexOf('--image');
        expect(imageIndex).toBeGreaterThanOrEqual(0);
        stagedImage = args[imageIndex + 1]!;
        expect(existsSync(stagedImage)).toBe(true);
        expect(args.indexOf('--image')).toBeLessThan(args.indexOf('--async'));
        return { code: 0, stdout: '{"id":"image-video-1"}', stderr: '' };
      }
      return { code: 0, stdout: '{"url":"https://cdn.openart.ai/result.mp4"}', stderr: '' };
    };
    const { calls: fetchCalls, fetchFn } = stubFetch([
      producerResponse('{"style":"photoreal","prompt":"Animate the same blue fox.","duration":5,"aspect_ratio":"16:9"}'),
      new Response(Buffer.from('png-data'), {
        headers: { 'content-type': 'image/png', 'content-length': '8' },
      }),
      new Response(Buffer.from('openart-video')),
    ]);
    try {
      const result = await makeVideo({
        text: 'Animate the fox.',
        references: [{
          url: 'https://cdn.discordapp.com/attachments/channel/message/fox.png',
          name: 'character.png',
          contentType: 'image/png',
        }],
      }, opts(fetchFn, {
        models: { ...models, photoreal: 'openart/muse-video-2' },
        openartToken: 'openart-test-token',
        openartHome: home,
        run,
        lookupFn: async () => [{ address: '203.0.113.10', family: 4 }],
      }));
      expect(fetchCalls[1]!.url).toBe('https://cdn.discordapp.com/attachments/channel/message/fox.png');
      expect(fetchCalls[1]!.init?.redirect).toBe('error');
      expect(result.references).toMatchObject({ count: 1, mode: 'image2video' });
      expect(existsSync(stagedImage)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('rejects private OpenArt reference resolutions and falls back to text-only', async () => {
    const lookupFn = vi.fn(async () => [{ address: '10.0.0.5', family: 4 }]);
    const { calls: fetchCalls, fetchFn } = stubFetch([
      producerResponse('{"style":"photoreal","prompt":"Animate a red fox.","duration":5,"aspect_ratio":"16:9"}'),
      new Response(Buffer.from('openart-video')),
    ]);
    const { calls: openArtCalls, run } = stubRun([
      { code: 0, stdout: '{"id":"text-video-1"}', stderr: '' },
      { code: 0, stdout: '{"url":"https://cdn.openart.ai/result.mp4"}', stderr: '' },
    ]);
    const result = await makeVideo({
      text: 'Animate this fox.',
      references: [{
        url: 'https://cdn.discordapp.com/attachments/channel/message/fox.png',
        name: 'character.png',
        contentType: 'image/png',
      }],
    }, opts(fetchFn, {
      models: { ...models, photoreal: 'openart/muse-video-2' },
      openartToken: 'openart-test-token',
      lookupFn,
      run,
    }));

    expect(lookupFn).toHaveBeenCalledWith('cdn.discordapp.com', { all: true });
    expect(fetchCalls.map((call) => call.url)).not.toContain(
      'https://cdn.discordapp.com/attachments/channel/message/fox.png',
    );
    expect(openArtCalls[0]!.args).not.toContain('--image');
    expect(result.references?.mode).toBe('text');
  });

  it('cancels an oversized streamed reference without a content length and falls back to text-only', async () => {
    const canceled = vi.fn();
    const oversizedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10 * 1024 * 1024));
        controller.enqueue(new Uint8Array(1));
      },
      cancel: canceled,
    });
    const { fetchFn } = stubFetch([
      producerResponse('{"style":"photoreal","prompt":"Animate a red fox.","duration":5,"aspect_ratio":"16:9"}'),
      new Response(oversizedBody, { headers: { 'content-type': 'image/png' } }),
      new Response(Buffer.from('openart-video')),
    ]);
    const { calls: openArtCalls, run } = stubRun([
      { code: 0, stdout: '{"id":"text-video-1"}', stderr: '' },
      { code: 0, stdout: '{"url":"https://cdn.openart.ai/result.mp4"}', stderr: '' },
    ]);
    const result = await makeVideo({
      text: 'Animate this fox.',
      references: [{
        url: 'https://cdn.discordapp.com/attachments/channel/message/fox.png',
        name: 'character.png',
        contentType: 'image/png',
      }],
    }, opts(fetchFn, {
      models: { ...models, photoreal: 'openart/muse-video-2' },
      openartToken: 'openart-test-token',
      lookupFn: async () => [{ address: '203.0.113.10', family: 4 }],
      run,
    }));

    expect(canceled).toHaveBeenCalledOnce();
    expect(openArtCalls[0]!.args).not.toContain('--image');
    expect(result.references?.mode).toBe('text');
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
    const { fetchFn } = stubFetch([
      producerResponse('{"style":"anime","prompt":"A paper crane flies.","duration":5,"aspect_ratio":"16:9"}'),
      jsonResponse({ code: 1001, message: 'invalid request' }),
    ]);
    await expect(makeVideo({ text: 'paper crane', style: 'anime' }, opts(fetchFn))).rejects.toThrow(
      'Kling: invalid request',
    );
  });
});

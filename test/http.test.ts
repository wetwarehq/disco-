import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Envelope } from '../src/envelope.js';
import { loadRuntime, parseFleet } from '../src/fleet/config.js';
import { createHttpServer, type AnswerResult, type HttpDeps } from '../src/http/server.js';
import { Queue } from '../src/queue/queue.js';
import type { Route } from '../src/router/rules.js';
import type { ParseResult } from '../src/tools/parse.js';
import type { ImageRenderResult } from '../src/tools/image.js';
import type { VideoResult } from '../src/tools/video.js';

const fleet = parseFleet({
  bots: [{ name: 'a', tokenEnv: 'TOKEN', role: 'builder', channels: [] }],
  defaults: { specbases: [] },
});
const token = 'test-http-token';
const linearSecret = 'test-linear-webhook-secret';
const githubSecret = 'test-github-webhook-secret';
const servers: Server[] = [];
const videoActivityDefaults: Pick<
  NonNullable<HttpDeps['activity']>,
  'video' | 'publishVideo' | 'postVideo' | 'reserveVideoSlot' | 'releaseVideoSlot'
> = {
  video: async () => ({
    style: 'photoreal',
    prompt: 'A marble rolls across the floor.',
    model: 'video-model',
    duration: 5,
    bytes: Buffer.from('video-bytes'),
  }),
  publishVideo: async () => ({ id: 'clip-app', url: 'https://apps.example/a/clip-app/' }),
  postVideo: async () => {},
  reserveVideoSlot: () => true,
  releaseVideoSlot: () => {},
};

async function listen(
  answer: (e: Envelope, r: Route) => Promise<AnswerResult> = async () => ({ text: 'stub reply' }),
  linearWebhook?: HttpDeps['linearWebhook'],
  githubWebhook?: HttpDeps['githubWebhook'],
  parse?: HttpDeps['parse'],
  activity?: HttpDeps['activity'],
) {
  const server = createHttpServer({
    token,
    fleet,
    answer,
    ...(parse ? { parse } : {}),
    ...(linearWebhook ? { linearWebhook } : {}),
    ...(githubWebhook ? { githubWebhook } : {}),
    ...(activity ? { activity } : {}),
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
  servers.push(server);
  const address = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${address.port}` };
}

function ask(url: string, body: unknown, auth = true): Promise<Response> {
  return fetch(`${url}/ask`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(auth ? { authorization: `Bearer ${token}` } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function linearBody(webhookTimestamp = Date.now()): string {
  return JSON.stringify({
    webhookTimestamp,
    type: 'Issue',
    action: 'create',
    actor: { name: 'Ari' },
    data: { identifier: 'WET-123', title: 'New issue', url: 'https://linear.app/issue/WET-123' },
  });
}

function postLinear(url: string, body: string, headers: Record<string, string> = {}): Promise<Response> {
  const signature = createHmac('sha256', linearSecret).update(body).digest('hex');
  return fetch(`${url}/webhooks/linear`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'linear-signature': signature,
      ...headers,
    },
    body,
  });
}

function githubBody(event: string, action: string): string {
  if (event === 'ping') return JSON.stringify({ zen: 'Keep it logically awesome.' });
  return JSON.stringify({
    action,
    number: 12,
    repository: { full_name: 'wetwareorg/helix' },
    pull_request: {
      number: 12,
      title: 'Add a feature',
      html_url: 'https://github.com/wetwareorg/helix/pull/12',
      user: { login: 'alice' },
    },
  });
}

function postGitHub(
  url: string,
  event: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  const signature = createHmac('sha256', githubSecret).update(body).digest('hex');
  return fetch(`${url}/webhooks/github`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-hub-signature-256': `sha256=${signature}`,
      ...headers,
    },
    body,
  });
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
  vi.restoreAllMocks();
});

describe('HTTP server', () => {
  it('loads HTTP listener settings with loopback defaults', () => {
    const defaults = loadRuntime({ HTTP_PORT: '', HTTP_HOST: '' });
    expect(defaults.httpToken).toBeUndefined();
    expect(defaults.httpPort).toBe(8787);
    expect(defaults.httpHost).toBe('127.0.0.1');
    expect(defaults.appsUrl).toBe('https://apps.getwetware.xyz');
    expect(defaults.appsToken).toBeUndefined();
    expect(defaults.linearWebhookSecret).toBeUndefined();
    expect(defaults.githubWebhookSecret).toBeUndefined();
    expect(defaults.hookToken).toBeUndefined();
    const configured = loadRuntime({
      HTTP_TOKEN: 'test-token',
      HOOK_TOKEN: 'hook-test-token',
      HTTP_PORT: '9000',
      HTTP_HOST: '0.0.0.0',
      APPS_URL: 'https://apps.example/',
      APPS_PUBLISH_TOKEN: 'apps-test-token',
      LINEAR_WEBHOOK_SECRET: 'linear-webhook-test',
      GITHUB_WEBHOOK_SECRET: 'github-webhook-test',
    });
    expect(configured.httpToken).toBe('test-token');
    expect(configured.hookToken).toBe('hook-test-token');
    expect(configured.httpPort).toBe(9000);
    expect(configured.httpHost).toBe('0.0.0.0');
    expect(configured.appsUrl).toBe('https://apps.example');
    expect(configured.appsToken).toBe('apps-test-token');
    expect(configured.linearWebhookSecret).toBe('linear-webhook-test');
    expect(configured.githubWebhookSecret).toBe('github-webhook-test');
  });

  it('serves unauthenticated health checks', async () => {
    const { url } = await listen();
    const response = await fetch(`${url}/health`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({ ok: true });
  });

  it('hides prompt-book routes when Activity publishing is disabled', async () => {
    const { url } = await listen();
    const response = await fetch(`${url}/activity/books/${'a'.repeat(20)}`);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not found' });
  });

  it('authenticates prompt books, returns metadata, and posts successful renders', async () => {
    const queue = new Queue(':memory:');
    try {
      const { book, token: bookToken } = queue.createPromptBook({
        bot: 'disco',
        channelId: 'channel-1',
        style: 'photoreal',
        prompts: ['cinematic shot of a marble in flight'],
      });
      const image: ImageRenderResult = {
        model: 'openrouter/google/gemini-3.1-flash-image',
        extension: 'png',
        mimeType: 'image/png',
        bytes: Buffer.from('image-bytes'),
      };
      const render = vi.fn(async () => image);
      const postImage = vi.fn(async () => {});
      const activity: NonNullable<HttpDeps['activity']> = {
        ...videoActivityDefaults,
        token: 'apps-publish-token',
        books: queue,
        models: fleet.defaults.image,
        render,
        postImage,
      };
      const { url } = await listen(undefined, undefined, undefined, undefined, activity);
      const headers = {
        authorization: 'Bearer apps-publish-token',
        'x-book-token': bookToken,
      };

      expect(
        (
          await fetch(`${url}/activity/books/${book.id}`, {
            headers: { ...headers, authorization: 'Bearer wrong' },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`${url}/activity/books/${'a'.repeat(20)}`, {
            headers,
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await fetch(`${url}/activity/books/${book.id}`, {
            headers: { ...headers, 'x-book-token': 'wrong' },
          })
        ).status,
      ).toBe(403);

      const metadata = await fetch(`${url}/activity/books/${book.id}`, { headers });
      expect(metadata.status).toBe(200);
      expect(await metadata.json()).toEqual({
        prompts: book.prompts,
        style: 'photoreal',
        renders: 0,
        remaining: 8,
        video: { status: null, index: null },
        videosRemaining: 1,
        expiresAt: book.expiresAt,
      });
      const response = await fetch(`${url}/activity/books/${book.id}/render`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ index: 0 }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        image: `data:image/png;base64,${image.bytes.toString('base64')}`,
        model: image.model,
        remaining: 7,
        posted: true,
      });
      expect(render).toHaveBeenCalledWith(book.prompts[0], fleet.defaults.image.photoreal, 'photoreal');
      expect(postImage).toHaveBeenCalledWith(
        'disco',
        'channel-1',
        `Image prompt: ${book.prompts[0]} · Model: ${image.model}`,
        image,
      );
    } finally {
      queue.close();
    }
  });

  it('rejects expired books, invalid indices, oversized bodies, wrong methods, and exhausted books', async () => {
    const queue = new Queue(':memory:');
    try {
      const now = Date.now();
      const expired = queue.createPromptBook(
        { bot: 'disco', channelId: 'channel-1', style: 'anime', prompts: ['a fox'] },
        now - 25 * 60 * 60 * 1000,
      );
      const live = queue.createPromptBook({
        bot: 'disco',
        channelId: 'channel-1',
        style: 'anime',
        prompts: ['a fox'],
      });
      const activity: NonNullable<HttpDeps['activity']> = {
        ...videoActivityDefaults,
        token: 'apps-publish-token',
        books: queue,
        models: fleet.defaults.image,
        render: async () => {
          throw new Error('should not render');
        },
        postImage: async () => {},
      };
      const { url } = await listen(undefined, undefined, undefined, undefined, activity);
      const headers = {
        authorization: 'Bearer apps-publish-token',
        'x-book-token': expired.token,
      };
      expect((await fetch(`${url}/activity/books/${expired.book.id}`, { headers })).status).toBe(410);
      expect(
        (
          await fetch(`${url}/activity/books/${live.book.id}/render`, {
            method: 'POST',
            headers: { ...headers, 'x-book-token': live.token, 'content-type': 'application/json' },
            body: JSON.stringify({ index: 1 }),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${url}/activity/books/${live.book.id}/render`, {
            method: 'POST',
            headers: { ...headers, 'x-book-token': live.token, 'content-type': 'application/json' },
            body: ' '.repeat(1025),
          })
        ).status,
      ).toBe(413);
      expect((await fetch(`${url}/activity/books/${live.book.id}/render`, { headers })).status).toBe(405);

      for (let index = 0; index < 8; index += 1) {
        expect(queue.claimPromptBookRender(live.book.id, live.token, 0).status).toBe('ok');
        queue.finishPromptBookRender(live.book.id, true);
      }
      expect(
        (
          await fetch(`${url}/activity/books/${live.book.id}/render`, {
            method: 'POST',
            headers: { ...headers, 'x-book-token': live.token, 'content-type': 'application/json' },
            body: JSON.stringify({ index: 0 }),
          })
        ).status,
      ).toBe(429);
    } finally {
      queue.close();
    }
  });

  it('returns conflict while another render is in flight and keeps successful renders charged', async () => {
    const queue = new Queue(':memory:');
    let startRender!: () => void;
    let finishRender!: (image: ImageRenderResult) => void;
    const started = new Promise<void>((resolve) => {
      startRender = resolve;
    });
    const pendingImage = new Promise<ImageRenderResult>((resolve) => {
      finishRender = resolve;
    });
    try {
      const { book, token: bookToken } = queue.createPromptBook({
        bot: 'disco',
        channelId: 'channel-1',
        style: 'anime',
        prompts: ['a fox'],
      });
      const render = vi.fn(async () => {
        startRender();
        return pendingImage;
      });
      const activity: NonNullable<HttpDeps['activity']> = {
        ...videoActivityDefaults,
        token: 'apps-publish-token',
        books: queue,
        models: fleet.defaults.image,
        render,
        postImage: async () => {},
      };
      const { url } = await listen(undefined, undefined, undefined, undefined, activity);
      const request = () =>
        fetch(`${url}/activity/books/${book.id}/render`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer apps-publish-token',
            'x-book-token': bookToken,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ index: 0 }),
        });
      const first = request();
      await started;
      expect((await request()).status).toBe(409);
      finishRender({
        model: 'openrouter/google/gemini-3.1-flash-image',
        extension: 'png',
        mimeType: 'image/png',
        bytes: Buffer.from('image'),
      });
      const response = await first;
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ posted: true, remaining: 7 });
      expect(queue.getPromptBook(book.id, bookToken)).toMatchObject({
        status: 'ok',
        book: { renders: 1 },
      });
    } finally {
      queue.close();
    }
  });

  it('returns a rendered image when channel posting fails without refunding the render', async () => {
    const queue = new Queue(':memory:');
    try {
      const { book, token } = queue.createPromptBook({
        bot: 'disco',
        channelId: 'channel-1',
        style: 'photoreal',
        prompts: ['a glass marble in flight'],
      });
      const image: ImageRenderResult = {
        model: 'openrouter/google/gemini-3.1-flash-image',
        extension: 'png',
        mimeType: 'image/png',
        bytes: Buffer.from('rendered-image'),
      };
      const activity: NonNullable<HttpDeps['activity']> = {
        ...videoActivityDefaults,
        token: 'apps-publish-token',
        books: queue,
        models: fleet.defaults.image,
        render: async () => image,
        postImage: async () => {
          throw new Error('channel unavailable');
        },
      };
      const { url } = await listen(undefined, undefined, undefined, undefined, activity);
      const response = await fetch(`${url}/activity/books/${book.id}/render`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer apps-publish-token',
          'x-book-token': token,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ index: 0 }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        image: `data:image/png;base64,${image.bytes.toString('base64')}`,
        model: image.model,
        remaining: 7,
        posted: false,
      });
      expect(queue.getPromptBook(book.id, token)).toMatchObject({
        status: 'ok',
        book: { renders: 1 },
      });
    } finally {
      queue.close();
    }
  });

  it('refunds the render claim when image rendering fails', async () => {
    const queue = new Queue(':memory:');
    try {
      const { book, token } = queue.createPromptBook({
        bot: 'disco',
        channelId: 'channel-1',
        style: 'photoreal',
        prompts: ['a glass marble in flight'],
      });
      const postImage = vi.fn(async () => {});
      const activity: NonNullable<HttpDeps['activity']> = {
        ...videoActivityDefaults,
        token: 'apps-publish-token',
        books: queue,
        models: fleet.defaults.image,
        render: async () => {
          throw new Error('provider unavailable');
        },
        postImage,
      };
      const { url } = await listen(undefined, undefined, undefined, undefined, activity);
      const response = await fetch(`${url}/activity/books/${book.id}/render`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer apps-publish-token',
          'x-book-token': token,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ index: 0 }),
      });

      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error: 'provider unavailable' });
      expect(postImage).not.toHaveBeenCalled();
      expect(queue.getPromptBook(book.id, token)).toMatchObject({
        status: 'ok',
        book: { renders: 0 },
      });
    } finally {
      queue.close();
    }
  });

  it('runs prompt-book clips in the background and exposes the published video URL', async () => {
    const queue = new Queue(':memory:');
    let startVideo!: () => void;
    let finishVideo!: (result: VideoResult) => void;
    let finishBackground!: () => void;
    const started = new Promise<void>((resolve) => {
      startVideo = resolve;
    });
    const backgroundFinished = new Promise<void>((resolve) => {
      finishBackground = resolve;
    });
    const pendingVideo = new Promise<VideoResult>((resolve) => {
      finishVideo = resolve;
    });
    let releases = 0;
    try {
      const { book, token: bookToken } = queue.createPromptBook({
        bot: 'disco',
        channelId: 'channel-1',
        style: 'anime',
        prompts: ['a fox running through snow --niji --ar 2:3'],
      });
      const video = vi.fn(async () => {
        startVideo();
        return pendingVideo;
      });
      const published = { id: 'clip-app', url: 'https://apps.example/a/clip-app/' };
      const publishVideo = vi.fn(async () => published);
      const postVideo = vi.fn(async () => {});
      const reserveVideoSlot = vi.fn(() => true);
      const releaseVideoSlot = vi.fn(() => {
        releases += 1;
        if (releases === 2) finishBackground();
      });
      const activity: NonNullable<HttpDeps['activity']> = {
        ...videoActivityDefaults,
        token: 'apps-publish-token',
        books: queue,
        models: fleet.defaults.image,
        video,
        publishVideo,
        postVideo,
        reserveVideoSlot,
        releaseVideoSlot,
        render: async () => {
          throw new Error('should not render');
        },
        postImage: async () => {},
      };
      const { url } = await listen(undefined, undefined, undefined, undefined, activity);
      const headers = {
        authorization: 'Bearer apps-publish-token',
        'x-book-token': bookToken,
        'content-type': 'application/json',
      };

      const initial = await fetch(`${url}/activity/books/${book.id}/video`, { headers });
      expect(await initial.json()).toEqual({ status: null, index: null, remaining: 1 });
      const response = await fetch(`${url}/activity/books/${book.id}/video`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ index: 0 }),
      });
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ status: 'running' });
      await started;

      const running = await fetch(`${url}/activity/books/${book.id}/video`, { headers });
      expect(await running.json()).toEqual({ status: 'running', index: 0, remaining: 0 });
      const duplicate = await fetch(`${url}/activity/books/${book.id}/video`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ index: 0 }),
      });
      expect(duplicate.status).toBe(409);
      expect(await duplicate.json()).toEqual({ error: 'busy' });

      const result: VideoResult = {
        style: 'anime',
        prompt: 'A fox runs through snow.',
        model: 'video-model',
        duration: 5,
        bytes: Buffer.from('video-bytes'),
      };
      finishVideo(result);
      await backgroundFinished;

      const done = await fetch(`${url}/activity/books/${book.id}/video`, { headers });
      expect(await done.json()).toEqual({
        status: 'done',
        index: 0,
        url: 'https://apps.example/a/clip-app/video.mp4',
        model: 'video-model',
        remaining: 0,
      });
      expect(video).toHaveBeenCalledWith(book.prompts[0], 'anime');
      expect(publishVideo).toHaveBeenCalledWith(result.bytes);
      expect(postVideo).toHaveBeenCalledWith(
        'disco',
        'channel-1',
        result,
        'https://apps.example/a/clip-app/video.mp4',
      );
      expect(releaseVideoSlot).toHaveBeenCalledTimes(2);
      expect(queue.getPromptBook(book.id, bookToken)).toMatchObject({
        status: 'ok',
        book: { videoStatus: 'done', videoUrl: 'https://apps.example/a/clip-app/video.mp4', videos: 1 },
      });
    } finally {
      queue.close();
    }
  });

  it('records video failures and refunds the one-clip quota', async () => {
    const queue = new Queue(':memory:');
    let finishBackground!: () => void;
    const backgroundFinished = new Promise<void>((resolve) => {
      finishBackground = resolve;
    });
    try {
      const { book, token: bookToken } = queue.createPromptBook({
        bot: 'disco',
        channelId: 'channel-1',
        style: 'photoreal',
        prompts: ['a marble rolling'],
      });
      const releaseVideoSlot = vi.fn(finishBackground);
      const activity: NonNullable<HttpDeps['activity']> = {
        ...videoActivityDefaults,
        token: 'apps-publish-token',
        books: queue,
        models: fleet.defaults.image,
        video: async () => {
          throw new Error('provider unavailable');
        },
        releaseVideoSlot,
        render: async () => {
          throw new Error('should not render');
        },
        postImage: async () => {},
      };
      const { url } = await listen(undefined, undefined, undefined, undefined, activity);
      const headers = {
        authorization: 'Bearer apps-publish-token',
        'x-book-token': bookToken,
        'content-type': 'application/json',
      };
      const response = await fetch(`${url}/activity/books/${book.id}/video`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ index: 0 }),
      });
      expect(response.status).toBe(202);
      await backgroundFinished;
      expect(queue.getPromptBook(book.id, bookToken)).toMatchObject({
        status: 'ok',
        book: {
          videos: 0,
          videoStatus: 'failed',
          videoIndex: 0,
          videoError: 'provider unavailable',
        },
      });
      expect(releaseVideoSlot).toHaveBeenCalledTimes(1);
      const status = await fetch(`${url}/activity/books/${book.id}/video`, { headers });
      expect(status.status).toBe(200);
      expect(await status.json()).toEqual({
        status: 'failed',
        index: 0,
        error: 'provider unavailable',
        remaining: 1,
      });
    } finally {
      queue.close();
    }
  });

  it('returns busy-fleet without claiming a clip when no shared slot is free', async () => {
    const queue = new Queue(':memory:');
    try {
      const { book, token: bookToken } = queue.createPromptBook({
        bot: 'disco',
        channelId: 'channel-1',
        style: 'photoreal',
        prompts: ['a marble rolling'],
      });
      const reserveVideoSlot = vi.fn(() => false);
      const releaseVideoSlot = vi.fn();
      const video = vi.fn();
      const activity: NonNullable<HttpDeps['activity']> = {
        ...videoActivityDefaults,
        token: 'apps-publish-token',
        books: queue,
        models: fleet.defaults.image,
        reserveVideoSlot,
        releaseVideoSlot,
        video,
        render: async () => {
          throw new Error('should not render');
        },
        postImage: async () => {},
      };
      const { url } = await listen(undefined, undefined, undefined, undefined, activity);
      const response = await fetch(`${url}/activity/books/${book.id}/video`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer apps-publish-token',
          'x-book-token': bookToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ index: 0 }),
      });

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'busy-fleet' });
      expect(video).not.toHaveBeenCalled();
      expect(releaseVideoSlot).not.toHaveBeenCalled();
      expect(queue.getPromptBook(book.id, bookToken)).toMatchObject({
        status: 'ok',
        book: { videos: 0, videoStatus: null },
      });
    } finally {
      queue.close();
    }
  });

  it('keeps a completed clip charged when channel posting fails', async () => {
    const queue = new Queue(':memory:');
    let finishBackground!: () => void;
    const backgroundFinished = new Promise<void>((resolve) => {
      finishBackground = resolve;
    });
    try {
      const { book, token: bookToken } = queue.createPromptBook({
        bot: 'disco',
        channelId: 'channel-1',
        style: 'photoreal',
        prompts: ['a marble rolling'],
      });
      const postVideo = vi.fn(async () => {
        throw new Error('channel unavailable');
      });
      const releaseVideoSlot = vi.fn(finishBackground);
      const activity: NonNullable<HttpDeps['activity']> = {
        ...videoActivityDefaults,
        token: 'apps-publish-token',
        books: queue,
        models: fleet.defaults.image,
        postVideo,
        releaseVideoSlot,
        render: async () => {
          throw new Error('should not render');
        },
        postImage: async () => {},
      };
      const { url } = await listen(undefined, undefined, undefined, undefined, activity);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const response = await fetch(`${url}/activity/books/${book.id}/video`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer apps-publish-token',
          'x-book-token': bookToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ index: 0 }),
      });
      expect(response.status).toBe(202);
      await backgroundFinished;

      expect(postVideo).toHaveBeenCalledTimes(1);
      expect(queue.getPromptBook(book.id, bookToken)).toMatchObject({
        status: 'ok',
        book: { videos: 1, videoStatus: 'done', videoModel: 'video-model' },
      });
      expect(releaseVideoSlot).toHaveBeenCalledTimes(1);
    } finally {
      queue.close();
    }
  });

  it('rejects missing and incorrect bearer tokens', async () => {
    const answer = vi.fn(async () => ({ text: 'should not run' }));
    const { url } = await listen(answer);
    for (const response of [await ask(url, { text: 'hello' }, false), await fetch(`${url}/ask`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    })]) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'unauthorized' });
    }
    expect(answer).not.toHaveBeenCalled();
  });

  it('validates text, session, bot, JSON, and request size', async () => {
    const { url } = await listen();
    for (const body of [
      { text: '' },
      { text: 'x'.repeat(8001) },
      { text: 'hello', session: 'bad session' },
      { text: 'hello', bot: 'unknown' },
    ]) {
      expect((await ask(url, body)).status).toBe(400);
    }
    const invalidJson = await ask(url, '{');
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toEqual({ error: 'invalid JSON' });
    expect((await ask(url, 'x'.repeat(64 * 1024 + 1))).status).toBe(413);
  });

  it('routes the default session and returns the answer', async () => {
    const app = { id: 'demo-app', url: 'https://apps.example/a/demo-app/' };
    const answer = vi.fn(async (_e: Envelope, _r: Route) => ({ text: 'stub reply', app }));
    const { url } = await listen(answer);
    const response = await ask(url, { text: 'what is WET-198?' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ reply: 'stub reply', app });
    expect(answer).toHaveBeenCalledOnce();
    const [envelope] = answer.mock.calls[0]!;
    expect(envelope).toMatchObject({
      channelId: 'http-default',
      parentChannelId: 'http-default',
      guildId: null,
      text: 'what is WET-198?',
    });
  });

  it('adds capped parsed context to HTTP ask envelopes and continues without context on parse failure', async () => {
    const markdown = '🙂'.repeat(40_000);
    const parsed: ParseResult = {
      url: 'https://example.com/page',
      title: 'Example page',
      pages: [{ url: 'https://example.com/page', title: 'Example page', markdown }],
      markdown,
      truncated: false,
    };
    const answer = vi.fn(async (_envelope: Envelope, _route: Route) => ({ text: 'stub reply' }));
    const parse = vi.fn(async () => parsed);
    const { url } = await listen(answer, undefined, undefined, parse);
    const response = await ask(url, { text: 'Explain https://example.com/page' });

    expect(response.status).toBe(200);
    const [envelope] = answer.mock.calls[0]!;
    expect(envelope.context?.url).toBe(parsed.url);
    expect(Buffer.byteLength(envelope.context!.markdown, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    parse.mockRejectedValueOnce(new Error('parser unavailable'));
    await ask(url, { text: 'Again https://example.com/page', session: 'second' });
    expect(answer.mock.calls[1]?.[0].context).toBeUndefined();
  });

  it('returns busy for the same bot and session while allowing another session', async () => {
    let release!: () => void;
    let markStarted!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const answer = vi.fn(async (_e: Envelope, r: Route) => {
      if (r.session.endsWith('http-default')) {
        markStarted();
        await pending;
      }
      return { text: 'done' };
    });
    const { url } = await listen(answer);
    const first = ask(url, { text: 'first' });
    await started;
    const busy = await ask(url, { text: 'second' });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ error: 'busy' });
    const other = await ask(url, { text: 'other session', session: 'other' });
    expect(other.status).toBe(200);
    release();
    expect((await first).status).toBe(200);
    expect(answer).toHaveBeenCalledTimes(2);
  });

  it('does not expose answer errors in the response', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    let attempts = 0;
    const answer = vi.fn(async () => {
      if (attempts++ === 0) throw new Error('private failure detail');
      return { text: 'recovered' };
    });
    const { url } = await listen(answer);
    const response = await ask(url, { text: 'hello' });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'run failed' });
    expect(log).toHaveBeenCalledWith('http /ask failed:', 'private failure detail');
    const retry = await ask(url, { text: 'hello' });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ reply: 'recovered' });
  });

  it('returns 405 for other /ask methods and 404 for unknown paths', async () => {
    const { url } = await listen();
    const method = await fetch(`${url}/ask`, { method: 'GET' });
    expect(method.status).toBe(405);
    expect(await method.json()).toEqual({ error: 'method not allowed' });
    const missing = await fetch(`${url}/missing`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'not found' });
  });

  it('notifies asynchronously after a valid Linear webhook signature', async () => {
    const notify = vi.fn(async (_content: string) => {});
    const { url } = await listen(undefined, { secret: linearSecret, notify });
    const response = await postLinear(url, linearBody(), { 'linear-delivery': 'delivery-1' });

    expect(response.status).toBe(200);
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith('**WET-123** created by Ari: New issue <https://linear.app/issue/WET-123>'),
    );
  });

  it('rejects a bad signature and a stale timestamp without notifying', async () => {
    const notify = vi.fn(async (_content: string) => {});
    const { url } = await listen(undefined, { secret: linearSecret, notify });

    expect((await postLinear(url, linearBody(), { 'linear-signature': 'invalid' })).status).toBe(401);
    expect((await postLinear(url, linearBody(Date.now() - 60_001))).status).toBe(401);
    expect(notify).not.toHaveBeenCalled();
  });

  it('deduplicates Linear delivery IDs', async () => {
    const notify = vi.fn(async (_content: string) => {});
    const { url } = await listen(undefined, { secret: linearSecret, notify });
    const body = linearBody();

    expect((await postLinear(url, body, { 'linear-delivery': 'delivery-duplicate' })).status).toBe(200);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    expect((await postLinear(url, body, { 'linear-delivery': 'delivery-duplicate' })).status).toBe(200);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('returns success and logs when Discord notification fails', async () => {
    const notify = vi.fn(async () => {
      throw new Error('Discord unavailable');
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { url } = await listen(undefined, { secret: linearSecret, notify });

    expect((await postLinear(url, linearBody())).status).toBe(200);
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith('linear webhook notify failed:', 'Discord unavailable'));
  });

  it('hides an unconfigured webhook and rejects bodies over 1 MiB', async () => {
    const unconfigured = await listen();
    expect((await postLinear(unconfigured.url, linearBody())).status).toBe(404);

    const configured = await listen(undefined, { secret: linearSecret, notify: async () => {} });
    const oversized = `{"webhookTimestamp":${Date.now()},"data":"${'x'.repeat(1024 * 1024)}"}`;
    expect((await postLinear(configured.url, oversized)).status).toBe(413);
  });

  it('authenticates GitHub webhooks and acknowledges ping without notifying', async () => {
    let finishNotify!: () => void;
    const notify = vi.fn(
      (_content: string) =>
        new Promise<void>((resolve) => {
          finishNotify = resolve;
        }),
    );
    const { url } = await listen(undefined, undefined, { secret: githubSecret, notify });
    const body = githubBody('pull_request', 'opened');

    const valid = await postGitHub(url, 'pull_request', body);
    expect(valid.status).toBe(200);
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        '**wetwareorg/helix#12** PR opened by alice: Add a feature <https://github.com/wetwareorg/helix/pull/12>',
      ),
    );
    finishNotify();
    expect((await postGitHub(url, 'pull_request', body, { 'x-hub-signature-256': 'sha256=invalid' })).status).toBe(
      401,
    );

    const ping = await postGitHub(url, 'ping', githubBody('ping', 'ping'));
    expect(ping.status).toBe(200);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('deduplicates GitHub deliveries and hides an unconfigured webhook', async () => {
    const notify = vi.fn(async (_content: string) => {});
    const configured = await listen(undefined, undefined, { secret: githubSecret, notify });
    const body = githubBody('pull_request', 'opened');
    const headers = { 'x-github-delivery': 'delivery-1' };

    expect((await postGitHub(configured.url, 'pull_request', body, headers)).status).toBe(200);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    expect((await postGitHub(configured.url, 'pull_request', body, headers)).status).toBe(200);
    expect(notify).toHaveBeenCalledTimes(1);

    const unconfigured = await listen();
    expect((await postGitHub(unconfigured.url, 'pull_request', body)).status).toBe(404);
  });

  it('rejects GitHub webhook bodies over 1 MiB', async () => {
    const { url } = await listen(undefined, undefined, {
      secret: githubSecret,
      notify: vi.fn(async (_content: string) => {}),
    });
    const oversized = 'x'.repeat(1024 * 1024 + 1);
    expect((await postGitHub(url, 'ping', oversized)).status).toBe(413);
  });
});

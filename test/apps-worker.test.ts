import { afterEach, describe, expect, it, vi } from 'vitest';
import { handle, type Env, type R2Like, type R2Range, type R2Value } from '../apps/worker/src/handler.js';

class MemoryBucket implements R2Like {
  private objects = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  readonly gets: { key: string; options?: { range?: R2Range } }[] = [];

  async get(key: string, options?: { range?: R2Range }) {
    this.gets.push({ key, options });
    const object = this.objects.get(key);
    if (!object) return null;
    let start = 0;
    let end = object.bytes.length;
    const range = options?.range;
    if (range && 'suffix' in range) {
      start = Math.max(0, object.bytes.length - range.suffix);
    } else if (range) {
      start = range.offset ?? 0;
      if (range.length !== undefined) end = Math.min(object.bytes.length, start + range.length);
    }
    const bytes = object.bytes.subarray(start, end);
    return {
      size: object.bytes.length,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
    };
  }

  async head(key: string) {
    const object = this.objects.get(key);
    return object ? { size: object.bytes.length } : null;
  }

  async put(key: string, value: R2Value, options?: { httpMetadata?: { contentType?: string } }) {
    let bytes: Uint8Array;
    if (typeof value === 'string') {
      bytes = new TextEncoder().encode(value);
    } else if (value === null) {
      bytes = new Uint8Array();
    } else if (value instanceof ReadableStream) {
      bytes = new Uint8Array(await new Response(value).arrayBuffer());
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value);
    } else {
      bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    this.objects.set(key, { bytes, contentType: options?.httpMetadata?.contentType });
  }

  async text(key: string): Promise<string | null> {
    const object = this.objects.get(key);
    return object ? new TextDecoder().decode(object.bytes) : null;
  }

  contentType(key: string): string | undefined {
    return this.objects.get(key)?.contentType;
  }
}

const clientId = '1585972355900121212';
const token = 'worker-publish-token';
const shellHtml = '<html><script>window.DISCORD_CLIENT_ID = __DISCORD_CLIENT_ID__;</script></html>';

function makeEnv(): Env {
  return {
    BUCKET: new MemoryBucket(),
    PUBLISH_TOKEN: token,
    DISCO_URL: 'https://disco.getwetware.xyz',
    DISCORD_CLIENT_ID: clientId,
    ASSETS: {
      fetch: async () => new Response(shellHtml, { headers: { 'content-type': 'text/html' } }),
    },
  };
}

function req(path: string, init?: RequestInit): Request {
  return new Request(`https://apps.getwetware.xyz${path}`, init);
}

function authHeaders(contentType?: string): HeadersInit {
  return {
    authorization: `Bearer ${token}`,
    ...(contentType ? { 'content-type': contentType } : {}),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('disco-apps worker', () => {
  it('serves the default Activity shell with its client id', async () => {
    const env = makeEnv();
    const response = await handle(req('/'), env);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(await response.text()).toContain(`window.DISCORD_CLIENT_ID = "${clientId}"`);
  });

  it('serves HEAD for the Activity shell with GET headers and no body', async () => {
    const env = makeEnv();
    const response = await handle(req('/', { method: 'HEAD' }), env);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(await response.text()).toBe('');
  });

  it('serves R2 app assets with extension content types and cache headers', async () => {
    const env = makeEnv();
    const contentTypes: Record<string, string> = {
      html: 'text/html; charset=utf-8',
      js: 'text/javascript; charset=utf-8',
      mjs: 'text/javascript; charset=utf-8',
      css: 'text/css; charset=utf-8',
      json: 'application/json; charset=utf-8',
      svg: 'image/svg+xml',
      png: 'image/png',
      jpg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      wasm: 'application/wasm',
      glb: 'model/gltf-binary',
      gltf: 'model/gltf+json',
      mp3: 'audio/mpeg',
      mp4: 'video/mp4',
      woff2: 'font/woff2',
      txt: 'text/plain; charset=utf-8',
      bin: 'application/octet-stream',
    };
    for (const extension of Object.keys(contentTypes)) {
      await env.BUCKET.put(`apps/demo/file.${extension}`, 'data');
      const response = await handle(req(`/a/demo/file.${extension}`), env);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe(contentTypes[extension]);
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('accept-ranges')).toBe('bytes');
      expect(response.headers.get('cache-control')).toBe(
        extension === 'html' ? 'no-cache' : 'public, max-age=31536000, immutable',
      );
    }
    await env.BUCKET.put('apps/demo/index.html', '<main>home</main>');
    const home = await handle(req('/a/demo/'), env);
    expect(await home.text()).toBe('<main>home</main>');
    expect(home.headers.get('cache-control')).toBe('no-cache');
  });

  it.each([
    { range: 'bytes=2-5', body: '2345', contentRange: 'bytes 2-5/10', r2Range: { offset: 2, length: 4 } },
    { range: 'bytes=4-', body: '456789', contentRange: 'bytes 4-9/10', r2Range: { offset: 4, length: 6 } },
    { range: 'bytes=-3', body: '789', contentRange: 'bytes 7-9/10', r2Range: { suffix: 3 } },
  ])('serves a single $range request from R2', async ({ range, body, contentRange, r2Range }) => {
    const env = makeEnv();
    await env.BUCKET.put('apps/demo/video.mp4', '0123456789');
    const bucket = env.BUCKET as MemoryBucket;

    const response = await handle(req('/a/demo/video.mp4', { headers: { range } }), env);

    expect(response.status).toBe(206);
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(response.headers.get('content-range')).toBe(contentRange);
    expect(response.headers.get('content-length')).toBe(String(body.length));
    expect(await response.text()).toBe(body);
    expect(bucket.gets.at(-1)).toEqual({
      key: 'apps/demo/video.mp4',
      options: { range: r2Range },
    });
  });

  it.each(['bytes=10-', 'bytes=5-2', 'bytes=-0'])(
    'returns 416 for an unsatisfiable range %s',
    async (range) => {
      const env = makeEnv();
      await env.BUCKET.put('apps/demo/video.mp4', '0123456789');

      const response = await handle(req('/a/demo/video.mp4', { headers: { range } }), env);

      expect(response.status).toBe(416);
      expect(response.headers.get('content-range')).toBe('bytes */10');
      expect(response.headers.get('accept-ranges')).toBe('bytes');
      expect(response.headers.get('content-length')).toBe('0');
    },
  );

  it.each(['items=2-5', 'bytes=0-1,4-5', 'bytes=-'])(
    'ignores unsupported Range header %s',
    async (range) => {
      const env = makeEnv();
      await env.BUCKET.put('apps/demo/video.mp4', '0123456789');
      const bucket = env.BUCKET as MemoryBucket;

      const response = await handle(req('/a/demo/video.mp4', { headers: { range } }), env);

      expect(response.status).toBe(200);
      expect(response.headers.get('content-length')).toBe('10');
      expect(response.headers.get('content-range')).toBeNull();
      expect(await response.text()).toBe('0123456789');
      expect(bucket.gets.at(-1)).toEqual({ key: 'apps/demo/video.mp4', options: undefined });
    },
  );

  it('ignores Range on HEAD and returns the full representation metadata', async () => {
    const env = makeEnv();
    const content = '<main>home</main>';
    await env.BUCKET.put('apps/demo/index.html', content);
    const bucket = env.BUCKET as MemoryBucket;

    const response = await handle(
      req('/a/demo/', { method: 'HEAD', headers: { range: 'bytes=1-2' } }),
      env,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(Buffer.byteLength(content)));
    expect(response.headers.get('content-range')).toBeNull();
    expect(await response.text()).toBe('');
    expect(bucket.gets.at(-1)).toEqual({ key: 'apps/demo/index.html', options: undefined });
  });

  it('serves HEAD for an app file with GET headers and no body', async () => {
    const env = makeEnv();
    await env.BUCKET.put('apps/demo/index.html', '<main>home</main>');

    const response = await handle(req('/a/demo/', { method: 'HEAD' }), env);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(await response.text()).toBe('');
  });

  it('returns a bodyless 404 for HEAD on an unknown app', async () => {
    const response = await handle(req('/a/unknown/'), makeEnv());
    const head = await handle(req('/a/unknown/', { method: 'HEAD' }), makeEnv());
    expect(head.status).toBe(response.status);
    expect(await head.text()).toBe('');
  });

  it('returns 404 for a missing app file or an unknown route', async () => {
    const env = makeEnv();
    expect((await handle(req('/a/demo/missing.js'), env)).status).toBe(404);
    expect((await handle(req('/unknown'), env)).status).toBe(404);
  });

  it('requires bearer auth and stores uploaded app files with their content type', async () => {
    const env = makeEnv();
    const unauthorized = await handle(
      req('/api/apps/demo/index.html', { method: 'PUT', body: 'nope' }),
      env,
    );
    expect(unauthorized.status).toBe(401);

    const response = await handle(
      req('/api/apps/demo/index.html', {
        method: 'PUT',
        headers: authHeaders('text/html; charset=utf-8'),
        body: '<h1>hello</h1>',
      }),
      env,
    );
    expect(response.status).toBe(200);
    expect(await (env.BUCKET as MemoryBucket).text('apps/demo/index.html')).toBe('<h1>hello</h1>');
    expect((env.BUCKET as MemoryBucket).contentType('apps/demo/index.html')).toBe('text/html; charset=utf-8');
  });

  it('proxies prompt-book GET and render POST with the publishing and book tokens', async () => {
    const env = makeEnv();
    const upstreamFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('{"prompts":["a fox"],"style":"anime","renders":0,"remaining":8}', {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-upstream': 'kept' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('{"image":"data:image/png;base64,YQ==","model":"image-model","remaining":7}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', upstreamFetch);
    const id = 'abcdef0123456789abcd';
    const get = await handle(
      req(`/api/books/${id}`, { headers: { 'x-book-token': 'private-book-token' } }),
      env,
    );
    const postBody = '{"index":0}';
    const post = await handle(
      req(`/api/books/${id}/render`, {
        method: 'POST',
        headers: { 'x-book-token': 'private-book-token', 'content-type': 'application/json' },
        body: postBody,
      }),
      env,
    );

    expect(get.status).toBe(200);
    expect(get.headers.get('x-upstream')).toBe('kept');
    expect(await get.text()).toBe('{"prompts":["a fox"],"style":"anime","renders":0,"remaining":8}');
    expect(post.status).toBe(200);
    expect(await post.text()).toBe('{"image":"data:image/png;base64,YQ==","model":"image-model","remaining":7}');
    expect(upstreamFetch).toHaveBeenCalledTimes(2);
    const [getUrl, getInit] = upstreamFetch.mock.calls[0]!;
    expect(String(getUrl)).toBe(`https://disco.getwetware.xyz/activity/books/${id}`);
    expect(new Headers(getInit?.headers).get('authorization')).toBe(`Bearer ${token}`);
    expect(new Headers(getInit?.headers).get('x-book-token')).toBe('private-book-token');
    const [postUrl, postInit] = upstreamFetch.mock.calls[1]!;
    expect(String(postUrl)).toBe(`https://disco.getwetware.xyz/activity/books/${id}/render`);
    expect(postInit?.method).toBe('POST');
    expect(new Headers(postInit?.headers).get('authorization')).toBe(`Bearer ${token}`);
    expect(new Headers(postInit?.headers).get('x-book-token')).toBe('private-book-token');
    expect(new TextDecoder().decode(postInit?.body as Uint8Array)).toBe(postBody);
  });

  it('proxies prompt-book video GET and POST with the publishing and book tokens', async () => {
    const env = makeEnv();
    const upstreamFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('{"status":"running","index":0,"remaining":0}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('{"status":"running"}', {
          status: 202,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', upstreamFetch);
    const id = 'abcdef0123456789abcd';
    const headers = { 'x-book-token': 'private-book-token' };
    const get = await handle(req(`/api/books/${id}/video`, { headers }), env);
    const postBody = '{"index":0}';
    const post = await handle(
      req(`/api/books/${id}/video`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: postBody,
      }),
      env,
    );

    expect(get.status).toBe(200);
    expect(await get.text()).toBe('{"status":"running","index":0,"remaining":0}');
    expect(post.status).toBe(202);
    expect(await post.text()).toBe('{"status":"running"}');
    expect(upstreamFetch).toHaveBeenCalledTimes(2);
    const [getUrl, getInit] = upstreamFetch.mock.calls[0]!;
    expect(String(getUrl)).toBe(`https://disco.getwetware.xyz/activity/books/${id}/video`);
    expect(getInit?.method).toBe('GET');
    expect(new Headers(getInit?.headers).get('authorization')).toBe(`Bearer ${token}`);
    expect(new Headers(getInit?.headers).get('x-book-token')).toBe('private-book-token');
    const [postUrl, postInit] = upstreamFetch.mock.calls[1]!;
    expect(String(postUrl)).toBe(`https://disco.getwetware.xyz/activity/books/${id}/video`);
    expect(postInit?.method).toBe('POST');
    expect(new Headers(postInit?.headers).get('authorization')).toBe(`Bearer ${token}`);
    expect(new Headers(postInit?.headers).get('x-book-token')).toBe('private-book-token');
    expect(new TextDecoder().decode(postInit?.body as Uint8Array)).toBe(postBody);
  });

  it('rejects invalid prompt-book ids, oversized POST bodies, and wrong methods', async () => {
    const env = makeEnv();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const invalidId = await handle(req('/api/books/INVALID'), env);
    const wrongGetMethod = await handle(
      req('/api/books/abcdef0123456789abcd', { method: 'POST', body: '{}' }),
      env,
    );
    const wrongRenderMethod = await handle(
      req('/api/books/abcdef0123456789abcd/render'),
      env,
    );
    const wrongVideoMethod = await handle(
      req('/api/books/abcdef0123456789abcd/video', { method: 'PUT' }),
      env,
    );
    const oversized = await handle(
      req('/api/books/abcdef0123456789abcd/render', {
        method: 'POST',
        body: 'x'.repeat(1025),
      }),
      env,
    );
    const oversizedVideo = await handle(
      req('/api/books/abcdef0123456789abcd/video', {
        method: 'POST',
        body: 'x'.repeat(1025),
      }),
      env,
    );

    expect(invalidId.status).toBe(400);
    expect(wrongGetMethod.status).toBe(405);
    expect(wrongRenderMethod.status).toBe(405);
    expect(wrongVideoMethod.status).toBe(405);
    expect(wrongVideoMethod.headers.get('allow')).toBe('GET, POST');
    expect(oversized.status).toBe(413);
    expect(oversizedVideo.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stores uploaded app bytes unchanged', async () => {
    const env = makeEnv();
    const bytes = new Uint8Array([0, 1, 127, 128, 255]);
    const uploaded = await handle(
      req('/api/apps/demo/file.bin', {
        method: 'PUT',
        headers: authHeaders('application/octet-stream'),
        body: bytes,
      }),
      env,
    );
    expect(uploaded.status).toBe(200);

    const served = await handle(req('/a/demo/file.bin'), env);
    expect([...new Uint8Array(await served.arrayBuffer())]).toEqual([...bytes]);
  });

  it('rejects an over-limit arrayBuffer when content-length is absent', async () => {
    const env = makeEnv();
    const body = new Uint8Array(25 * 1024 * 1024 + 1);
    const request = req('/api/apps/demo/large.bin', {
      method: 'PUT',
      headers: authHeaders('application/octet-stream'),
      body,
    });
    expect(request.headers.get('content-length')).toBeNull();

    const response = await handle(request, env);
    expect(response.status).toBe(413);
    expect(await (env.BUCKET as MemoryBucket).text('apps/demo/large.bin')).toBeNull();
  });

  it('rejects bad app ids and unsafe upload paths', async () => {
    const env = makeEnv();
    for (const path of [
      '/api/apps/Bad/index.html',
      '/api/apps/demo/%2E%2E%2Fsecret',
      '/api/apps/demo//index.html',
    ]) {
      const response = await handle(
        req(path, { method: 'PUT', headers: authHeaders('text/plain'), body: 'bad' }),
        env,
      );
      expect(response.status).toBe(400);
    }
  });

  it('round-trips a channel mapping and keeps GET unauthenticated', async () => {
    const env = makeEnv();
    const saved = await handle(
      req('/api/channels/1234567890', {
        method: 'PUT',
        headers: authHeaders('application/json'),
        body: JSON.stringify({ app: 'demo-app' }),
      }),
      env,
    );
    expect(saved.status).toBe(200);
    const loaded = await handle(req('/api/channels/1234567890'), env);
    expect(loaded.status).toBe(200);
    expect(await loaded.json()).toEqual({ app: 'demo-app' });

    const head = await handle(req('/api/channels/1234567890', { method: 'HEAD' }), env);
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe(loaded.headers.get('content-type'));
    expect(await head.text()).toBe('');
  });

  it('advertises HEAD alongside GET on supported routes', async () => {
    const env = makeEnv();
    expect((await handle(req('/', { method: 'POST' }), env)).headers.get('allow')).toBe('GET, HEAD');
    expect((await handle(req('/a/demo/', { method: 'POST' }), env)).headers.get('allow')).toBe('GET, HEAD');
    expect((await handle(req('/api/channels/123', { method: 'POST' }), env)).headers.get('allow')).toBe(
      'GET, HEAD, PUT',
    );
  });

  it('forwards key requests with the Worker token and only the session header', async () => {
    const upstream = vi.fn<typeof fetch>(async () => Response.json({ name: 'A_KEY', restart: 'scheduled' }));
    const env = {
      BUCKET: new MemoryBucket(),
      PUBLISH_TOKEN: 'secret',
      DISCO_URL: 'https://disco.test',
      DISCORD_CLIENT_ID: '42',
      UPSTREAM_FETCH: upstream,
    } satisfies Env;
    const post = (path: string, body: string, headers = {}) =>
      handle(
        new Request(`https://apps.test${path}`, {
          method: 'POST',
          body,
          headers: { 'content-type': 'application/json', authorization: 'Bearer caller', ...headers },
        }),
        env,
      );
    const requestBody = '{"name":"A_KEY","overwrite":true}';
    const response = await post('/api/keys', requestBody, {
      'x-key-session': 's',
      'cf-connecting-ip': '203.0.113.7',
      'x-client-ip': 'spoofed',
    });
    expect(await response.json()).toEqual({ name: 'A_KEY', restart: 'scheduled' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe('https://disco.test/activity/keys');
    expect(init!.body).toBe(requestBody);
    expect(Object.fromEntries(new Headers(init!.headers))).toEqual({
      authorization: 'Bearer secret',
      'content-type': 'application/json',
      'x-key-session': 's',
      'x-client-ip': '203.0.113.7',
    });
    await post('/api/keys/session', '{}');
    expect(upstream.mock.calls[1]![0]).toBe('https://disco.test/activity/keys/session');
    expect((await post('/api/keys', 'x'.repeat(33 * 1024))).status).toBe(413);
    expect((await handle(new Request('https://apps.test/api/keys'), env)).status).toBe(405);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('serves the key form so that published apps cannot frame it', async () => {
    const env = {
      BUCKET: new MemoryBucket(),
      PUBLISH_TOKEN: 'secret',
      DISCO_URL: 'https://disco.test',
      DISCORD_CLIENT_ID: '42',
      ASSETS: { fetch: async () => new Response('<meta content="__DISCORD_CLIENT_ID__">') },
    } satisfies Env;
    const response = await handle(new Request('https://apps.test/key'), env);
    expect(await response.text()).toBe('<meta content="42">');
    const csp = response.headers.get('content-security-policy');
    expect(csp).toContain('frame-ancestors https://discord.com https://*.discord.com');
    expect(csp).not.toContain('discordsays');
  });

  it('serves host passkey pages only as top-level documents', async () => {
    const assetFetch = vi.fn(async (_request: RequestInfo | URL) => new Response('<main>host approval</main>'));
    const env = {
      BUCKET: new MemoryBucket(),
      PUBLISH_TOKEN: 'secret',
      DISCO_URL: 'https://disco.test',
      DISCORD_CLIENT_ID: '42',
      HOST_HOSTNAME: 'host.test',
      ASSETS: { fetch: assetFetch },
    } satisfies Env;
    const response = await handle(new Request('https://host.test/host/enroll'), env);
    expect(await response.text()).toBe('<main>host approval</main>');
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(assetFetch.mock.calls[0]![0]).toMatchObject({ url: 'https://host.test/host' });
    expect((await handle(new Request('https://host.test/host/not-a-uuid'), env)).status).toBe(404);
    expect((await handle(new Request('https://host.test/api/host/not-a-route'), env)).status).toBe(404);
    expect((await handle(new Request('https://host.test/host/enroll', { method: 'POST' }), env)).status).toBe(405);
    expect((await handle(new Request('https://host.test/'), env)).status).toBe(404);
    expect((await handle(new Request('https://host.test/a/published-app'), env)).status).toBe(404);
    expect((await handle(new Request('https://apps.test/host/enroll'), env)).status).toBe(404);
    expect((await handle(new Request('https://apps.test/api/host/requests/123'), env)).status).toBe(404);

    await handle(new Request('https://host.test/host.js'), env);
    expect(assetFetch.mock.calls[1]![0]).toMatchObject({ url: 'https://host.test/host.js' });
  });

  it('proxies host passkey JSON and only forwards the trusted client IP', async () => {
    const upstream = vi.fn<typeof fetch>(async () => Response.json({ status: 'done', result: { output: 'ok' } }));
    const env = {
      BUCKET: new MemoryBucket(),
      PUBLISH_TOKEN: 'secret',
      DISCO_URL: 'https://disco.test',
      DISCORD_CLIENT_ID: '42',
      HOST_HOSTNAME: 'host.test',
      UPSTREAM_FETCH: upstream,
    } satisfies Env;
    const id = '123e4567-e89b-42d3-a456-426614174000';
    const body = '{"credentialId":"proof"}';
    const response = await handle(
      new Request(`https://host.test/api/host/requests/${id}/approve`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'cf-connecting-ip': '203.0.113.7',
          'x-client-ip': 'spoofed',
        },
        body,
      }),
      env,
    );
    expect(await response.json()).toEqual({ status: 'done', result: { output: 'ok' } });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe(`https://disco.test/activity/host/requests/${id}/approve`);
    expect(init).toMatchObject({ method: 'POST', body });
    expect(Object.fromEntries(new Headers(init!.headers))).toEqual({
      authorization: 'Bearer secret',
      'content-type': 'application/json',
      'x-client-ip': '203.0.113.7',
    });

    const status = await handle(new Request(`https://host.test/api/host/requests/${id}`), env);
    expect(status.status).toBe(200);
    expect(upstream.mock.calls[1]![0]).toBe(`https://disco.test/activity/host/requests/${id}`);
    expect(upstream.mock.calls[1]![1]).toMatchObject({ method: 'GET' });
    const oversized = await handle(
      new Request('https://host.test/api/host/enroll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'x'.repeat(17 * 1024),
      }),
      env,
    );
    expect(oversized.status).toBe(413);
    expect(upstream).toHaveBeenCalledTimes(2);
  });
});

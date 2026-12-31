export interface R2ObjectLike {
  body: ReadableStream<Uint8Array> | null;
  size: number;
}

export type R2Range =
  | { offset: number; length?: number }
  | { offset?: number; length: number }
  | { suffix: number };

export type R2Value = ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | null;

export interface R2Like {
  get(key: string, options?: { range?: R2Range }): Promise<R2ObjectLike | null>;
  head(key: string): Promise<Pick<R2ObjectLike, 'size'> | null>;
  put(
    key: string,
    value: R2Value,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
}

export interface Fetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface NotebookRoomStubLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface NotebookRoomNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): NotebookRoomStubLike;
}

export interface Env {
  BUCKET: R2Like;
  PUBLISH_TOKEN: string;
  DISCO_URL: string;
  DISCORD_CLIENT_ID: string;
  HOST_HOSTNAME?: string;
  ENSEMBLE_UPSTREAM_URL?: string;
  ASSETS?: Fetcher;
  NOTEBOOK_ROOMS?: NotebookRoomNamespaceLike;
  UPSTREAM_FETCH?: typeof fetch;
}

const MAX_APP_BYTES = 25 * 1024 * 1024;
const MAX_CHANNEL_BODY_BYTES = 16 * 1024;
const MAX_BOOK_BODY_BYTES = 1024;
const MAX_KEY_BODY_BYTES = 32 * 1024;
const MAX_HOST_BODY_BYTES = 16 * 1024;
const APP_ID = /^[a-z0-9-]{1,80}$/;
const BOOK_ID = /^[a-z0-9]{16,40}$/;
const CHANNEL_ID = /^\d{1,25}$/;
const BYTE_RANGE = /^bytes=(\d*)-(\d*)$/;
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'x-content-type-options': 'nosniff',
};

const CONTENT_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  wasm: 'application/wasm',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  woff2: 'font/woff2',
  txt: 'text/plain; charset=utf-8',
};

class BodyTooLarge extends Error {}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function methodNotAllowed(allow: string): Response {
  return new Response(JSON.stringify({ error: 'method not allowed' }), {
    status: 405,
    headers: { ...JSON_HEADERS, allow },
  });
}

function withoutBody(response: Response): Response {
  if (response.body) void response.body.cancel().catch(() => undefined);
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function validId(value: string): boolean {
  return APP_ID.test(value);
}

function parseRange(value: string, size: number): { range: R2Range; start: number; end: number } | null {
  const match = BYTE_RANGE.exec(value.trim());
  if (!match) return null;
  const [, startText, endText] = match;
  if (!startText) {
    if (!endText) return null;
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || size <= 0) return null;
    const start = Math.max(0, size - suffix);
    return { range: { suffix }, start, end: size - 1 };
  }
  const start = Number(startText);
  const requestedEnd = endText ? Number(endText) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start >= size || requestedEnd < start) {
    return null;
  }
  const end = Math.min(requestedEnd, size - 1);
  return { range: { offset: start, length: end - start + 1 }, start, end };
}

function rangeNotSatisfiable(size: number): Response {
  return new Response(null, {
    status: 416,
    headers: {
      'accept-ranges': 'bytes',
      'content-range': `bytes */${size}`,
      'content-length': '0',
    },
  });
}

function decodePathSegments(raw: string[], allowTrailingSlash: boolean): string[] | null {
  const parts = [...raw];
  if (allowTrailingSlash && parts.at(-1) === '') parts.pop();
  if (parts.some((part) => part === '')) return null;
  let decoded: string[];
  try {
    decoded = parts.map((part) => decodeURIComponent(part));
  } catch {
    return null;
  }
  if (decoded.some((part) => part === '.' || part === '..' || part.includes('/') || part.includes('\\'))) {
    return null;
  }
  if (decoded.join('/').length > 300) return null;
  return decoded;
}

async function authorized(request: Request, token: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const provided = request.headers.get('authorization') ?? '';
  const expected = `Bearer ${token}`;
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(provided)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: BufferSource, b: BufferSource) => boolean;
  };
  if (subtle.timingSafeEqual) return subtle.timingSafeEqual.call(crypto.subtle, providedHash, expectedHash);
  const left = new Uint8Array(providedHash);
  const right = new Uint8Array(expectedHash);
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left[i]! ^ right[i]!;
  return mismatch === 0;
}

async function readBounded(request: Request, limit: number): Promise<Uint8Array> {
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > limit) throw new BodyTooLarge();
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function putApp(request: Request, env: Env, pathname: string): Promise<Response> {
  if (!(await authorized(request, env.PUBLISH_TOKEN))) return json({ error: 'unauthorized' }, 401);
  const raw = pathname.slice('/api/apps/'.length).split('/');
  if (raw.length < 2) return json({ error: 'invalid app path' }, 400);
  let id: string;
  try {
    id = decodeURIComponent(raw[0]!);
  } catch {
    return json({ error: 'invalid app id' }, 400);
  }
  if (!validId(id)) return json({ error: 'invalid app id' }, 400);
  const segments = decodePathSegments(raw.slice(1), false);
  if (!segments || segments.length === 0) return json({ error: 'invalid app path' }, 400);
  const contentLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_APP_BYTES) {
    return json({ error: 'body too large' }, 413);
  }
  const contentType = request.headers.get('content-type')?.trim() || 'application/octet-stream';
  const buf = await request.arrayBuffer();
  if (buf.byteLength > MAX_APP_BYTES) return json({ error: 'body too large' }, 413);
  await env.BUCKET.put(`apps/${id}/${segments.join('/')}`, buf, {
    httpMetadata: { contentType },
  });
  return json({ ok: true });
}

async function putChannel(request: Request, env: Env, channelId: string): Promise<Response> {
  if (!(await authorized(request, env.PUBLISH_TOKEN))) return json({ error: 'unauthorized' }, 401);
  if (!CHANNEL_ID.test(channelId)) return json({ error: 'invalid channel id' }, 400);
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    return json({ error: 'expected JSON' }, 400);
  }
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder().decode(await readBounded(request, MAX_CHANNEL_BODY_BYTES)));
  } catch (error) {
    if (error instanceof BodyTooLarge) return json({ error: 'body too large' }, 413);
    return json({ error: 'invalid JSON' }, 400);
  }
  if (
    typeof data !== 'object' ||
    data === null ||
    !('app' in data) ||
    typeof data.app !== 'string' ||
    !validId(data.app)
  ) {
    return json({ error: 'invalid app id' }, 400);
  }
  await env.BUCKET.put(`channels/${channelId}`, JSON.stringify({ app: data.app }), {
    httpMetadata: { contentType: 'application/json' },
  });
  return json({ ok: true });
}

async function getChannel(env: Env, channelId: string): Promise<Response> {
  if (!CHANNEL_ID.test(channelId)) return json({ error: 'invalid channel id' }, 400);
  const object = await env.BUCKET.get(`channels/${channelId}`);
  if (!object?.body) return json({ error: 'not found' }, 404);
  let data: unknown;
  try {
    data = await new Response(object.body).json();
  } catch {
    return json({ error: 'not found' }, 404);
  }
  if (
    typeof data !== 'object' ||
    data === null ||
    !('app' in data) ||
    typeof data.app !== 'string' ||
    !validId(data.app)
  ) {
    return json({ error: 'not found' }, 404);
  }
  return json({ app: data.app });
}

async function proxyBook(request: Request, env: Env, pathname: string): Promise<Response> {
  const parts = pathname.slice('/api/books/'.length).split('/');
  const id = parts[0] ?? '';
  const action = parts[1] ?? '';
  if (
    !BOOK_ID.test(id) ||
    parts.length > 2 ||
    (parts.length === 2 && !['render', 'video'].includes(action))
  ) {
    return json({ error: 'invalid book id' }, 400);
  }
  const methods = action === 'video' ? ['GET', 'POST'] : [action === 'render' ? 'POST' : 'GET'];
  if (!methods.includes(request.method)) return methodNotAllowed(methods.join(', '));

  let body: Uint8Array | undefined;
  if (request.method === 'POST') {
    try {
      body = await readBounded(request, MAX_BOOK_BODY_BYTES);
    } catch (error) {
      if (error instanceof BodyTooLarge) return json({ error: 'body too large' }, 413);
      return json({ error: 'invalid request body' }, 400);
    }
  }

  const headers = new Headers({ authorization: `Bearer ${env.PUBLISH_TOKEN}` });
  const bookToken = request.headers.get('x-book-token');
  if (bookToken !== null) headers.set('x-book-token', bookToken);
  const contentType = request.headers.get('content-type');
  if (body !== undefined && contentType) headers.set('content-type', contentType);
  const suffix = action ? `/${action}` : '';
  const bodyBuffer = body === undefined ? undefined : new ArrayBuffer(body.byteLength);
  if (bodyBuffer && body !== undefined) new Uint8Array(bodyBuffer).set(body);
  const upstream = await fetch(new URL(`/activity/books/${id}${suffix}`, env.DISCO_URL), {
    method: request.method,
    headers,
    ...(bodyBuffer !== undefined ? { body: bodyBuffer } : {}),
  });
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: upstream.headers,
  });
}

async function proxyKeys(request: Request, env: Env, pathname: string): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    return json({ error: 'expected JSON' }, 400);
  }
  let body: Uint8Array;
  try {
    body = await readBounded(request, MAX_KEY_BODY_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLarge) return json({ error: 'body too large' }, 413);
    return json({ error: 'invalid request body' }, 400);
  }
  const headers = new Headers({
    authorization: `Bearer ${env.PUBLISH_TOKEN}`,
    'content-type': 'application/json',
  });
  const session = request.headers.get('x-key-session');
  if (session !== null) headers.set('x-key-session', session);
  const client = request.headers.get('cf-connecting-ip');
  if (client !== null) headers.set('x-client-ip', client);
  const fetchImpl = env.UPSTREAM_FETCH ?? fetch;
  const upstream = await fetchImpl(new URL(pathname.replace('/api/', '/activity/'), env.DISCO_URL).toString(), {
    method: 'POST',
    headers,
    body: new TextDecoder().decode(body),
  });
  return new Response(upstream.body, {
    status: upstream.status,
    headers: { ...JSON_HEADERS, 'cache-control': 'no-store' },
  });
}

async function proxyHost(request: Request, env: Env, pathname: string): Promise<Response> {
  const validPath =
    /^\/api\/host\/requests\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      pathname,
    ) ||
    /^\/api\/host\/requests\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/approve$/i.test(
      pathname,
    ) ||
    pathname === '/api/host/enroll/start' ||
    pathname === '/api/host/enroll';
  if (!validPath) return json({ error: 'not found' }, 404);
  const isGet = /^\/api\/host\/requests\/[0-9a-f-]{36}$/i.test(pathname);
  if (isGet ? request.method !== 'GET' : request.method !== 'POST') {
    return methodNotAllowed(isGet ? 'GET' : 'POST');
  }

  let body: Uint8Array | undefined;
  if (!isGet) {
    if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
      return json({ error: 'expected JSON' }, 400);
    }
    try {
      body = await readBounded(request, MAX_HOST_BODY_BYTES);
    } catch (error) {
      if (error instanceof BodyTooLarge) return json({ error: 'body too large' }, 413);
      return json({ error: 'invalid request body' }, 400);
    }
  }

  const headers = new Headers({
    authorization: `Bearer ${env.PUBLISH_TOKEN}`,
    'content-type': 'application/json',
  });
  const client = request.headers.get('cf-connecting-ip');
  if (client !== null) headers.set('x-client-ip', client);
  const fetchImpl = env.UPSTREAM_FETCH ?? fetch;
  const upstream = await fetchImpl(new URL(pathname.replace('/api/', '/activity/'), env.DISCO_URL).toString(), {
    method: request.method,
    headers,
    ...(body ? { body: new TextDecoder().decode(body) } : {}),
  });
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: { ...JSON_HEADERS, 'cache-control': 'no-store' },
  });
}

/** Published apps share this origin, so the key form is its own document that no app can frame. */
const KEY_PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  'frame-ancestors https://discord.com https://*.discord.com',
].join('; ');
const HOST_PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

async function serveKeyPage(request: Request, env: Env): Promise<Response> {
  if (!env.ASSETS) return json({ error: 'key page unavailable' }, 500);
  const asset = await env.ASSETS.fetch(new Request(new URL('/key', request.url)));
  if (!asset.ok) return asset;
  const html = (await asset.text()).replace('__DISCORD_CLIENT_ID__', env.DISCORD_CLIENT_ID);
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': KEY_PAGE_CSP,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  });
}

async function serveHostPage(request: Request, env: Env): Promise<Response> {
  if (!env.ASSETS) return json({ error: 'host page unavailable' }, 500);
  const asset = await env.ASSETS.fetch(new Request(new URL('/host', request.url)));
  if (!asset.ok) return asset;
  return new Response(await asset.text(), {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': HOST_PAGE_CSP,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  });
}

async function serveStaticAsset(request: Request, env: Env, pathname: string): Promise<Response> {
  if (!env.ASSETS) return json({ error: 'asset unavailable' }, 500);
  return env.ASSETS.fetch(new Request(new URL(pathname, request.url), request));
}

async function serveShell(request: Request, env: Env): Promise<Response> {
  if (!env.ASSETS) return json({ error: 'shell unavailable' }, 500);
  const asset = await env.ASSETS.fetch(new Request(new URL('/index.html', request.url)));
  if (!asset.ok) return asset;
  const html = (await asset.text()).replace('__DISCORD_CLIENT_ID__', JSON.stringify(env.DISCORD_CLIENT_ID));
  const headers = new Headers(asset.headers);
  headers.set('content-type', 'text/html; charset=utf-8');
  headers.set('cache-control', 'no-cache');
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(html, { status: asset.status, headers });
}

async function serveApp(request: Request, env: Env, pathname: string): Promise<Response> {
  const raw = pathname.slice('/a/'.length).split('/');
  if (!raw[0]) return json({ error: 'invalid app id' }, 400);
  let id: string;
  try {
    id = decodeURIComponent(raw[0]);
  } catch {
    return json({ error: 'invalid app id' }, 400);
  }
  if (!validId(id)) return json({ error: 'invalid app id' }, 400);
  const segments = decodePathSegments(raw.slice(1), true);
  if (!segments) return json({ error: 'invalid app path' }, 400);
  const isDirectory = raw.length === 1 || raw.at(-1) === '';
  const filePath = segments.length === 0 ? 'index.html' : `${segments.join('/')}${isDirectory ? '/index.html' : ''}`;
  const key = `apps/${id}/${filePath}`;
  const rangeHeader = request.method === 'GET' ? request.headers.get('range') : null;
  const rangeMatch = rangeHeader === null ? null : BYTE_RANGE.exec(rangeHeader.trim());
  const hasRange = rangeMatch !== null && Boolean(rangeMatch[1] || rangeMatch[2]);
  let rangeResult: ReturnType<typeof parseRange> = null;
  let object: R2ObjectLike | null;
  if (hasRange && rangeHeader !== null) {
    const metadata = await env.BUCKET.head(key);
    if (!metadata) return json({ error: 'not found' }, 404);
    rangeResult = parseRange(rangeHeader, metadata.size);
    if (!rangeResult) return rangeNotSatisfiable(metadata.size);
    object = await env.BUCKET.get(key, { range: rangeResult.range });
  } else {
    object = await env.BUCKET.get(key);
  }
  if (!object?.body) return json({ error: 'not found' }, 404);
  const extension = filePath.split('.').at(-1)?.toLowerCase() ?? '';
  const headers = new Headers({
    'content-type': CONTENT_TYPES[extension] ?? 'application/octet-stream',
    'x-content-type-options': 'nosniff',
    'cache-control': extension === 'html' ? 'no-cache' : 'public, max-age=31536000, immutable',
    'accept-ranges': 'bytes',
    'content-length': String(rangeResult ? rangeResult.end - rangeResult.start + 1 : object.size),
  });
  if (rangeResult) {
    headers.set('content-range', `bytes ${rangeResult.start}-${rangeResult.end}/${object.size}`);
    return new Response(object.body, { status: 206, headers });
  }
  return new Response(object.body, { headers });
}

const ENSEMBLE_PROXY_PREFIXES = ['/ensemble/pad/', '/ensemble/sshx/'] as const;

async function proxyEnsemble(request: Request, env: Env, url: URL): Promise<Response> {
  const upstreamBase = env.ENSEMBLE_UPSTREAM_URL?.trim();
  if (!upstreamBase) return json({ error: 'ensemble proxy not configured' }, 503);
  let target: URL;
  try {
    target = new URL(`${url.pathname}${url.search}`, upstreamBase.endsWith('/') ? upstreamBase : `${upstreamBase}/`);
  } catch {
    return json({ error: 'invalid ensemble upstream' }, 502);
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return json({ error: 'invalid ensemble upstream' }, 502);
  }
  const headers = new Headers(request.headers);
  headers.delete('host');
  headers.set('x-forwarded-host', url.host);
  headers.set('x-forwarded-proto', url.protocol.replace(/:$/, ''));
  const fetchImpl = env.UPSTREAM_FETCH ?? fetch;
  const init: RequestInit = {
    method: request.method,
    headers,
    redirect: 'manual',
    ...(request.method !== 'GET' && request.method !== 'HEAD' ? { body: request.body } : {}),
  };
  return await fetchImpl(target.toString(), init);
}

export async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  const isHostHostname = env.HOST_HOSTNAME !== undefined && url.hostname === env.HOST_HOSTNAME.toLowerCase();
  const isHostPage =
    pathname === '/host/enroll' ||
    /^\/host\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(pathname);
  const isHostRoute = pathname === '/host' || pathname.startsWith('/host/') || pathname.startsWith('/api/host/');
  const isHostSurface = isHostPage || pathname.startsWith('/api/host/') || pathname === '/host.js' || pathname === '/key.css';
  if (isHostHostname ? !isHostSurface : isHostRoute) return json({ error: 'not found' }, 404);
  try {
    let response: Response;
    if (ENSEMBLE_PROXY_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
      response = await proxyEnsemble(request, env, url);
    } else if (pathname === '/') {
      response =
        request.method === 'GET' || request.method === 'HEAD'
          ? await serveShell(request, env)
          : methodNotAllowed('GET, HEAD');
    } else if (pathname === '/key' || pathname === '/key.html') {
      response =
        request.method === 'GET' || request.method === 'HEAD'
          ? await serveKeyPage(request, env)
          : methodNotAllowed('GET, HEAD');
    } else if (pathname === '/host.js' || pathname === '/key.css') {
      response =
        request.method === 'GET' || request.method === 'HEAD'
          ? await serveStaticAsset(request, env, pathname)
          : methodNotAllowed('GET, HEAD');
    } else if (
      pathname === '/host/enroll' ||
      /^\/host\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(pathname)
    ) {
      response =
        request.method === 'GET' || request.method === 'HEAD'
          ? await serveHostPage(request, env)
          : methodNotAllowed('GET, HEAD');
    } else if (pathname.startsWith('/api/host/')) {
      response = await proxyHost(request, env, pathname);
    } else if (pathname === '/api/keys' || pathname === '/api/keys/session') {
      response = await proxyKeys(request, env, pathname);
    } else if (pathname.startsWith('/a/')) {
      response =
        request.method === 'GET' || request.method === 'HEAD'
          ? await serveApp(request, env, pathname)
          : methodNotAllowed('GET, HEAD');
    } else if (pathname.startsWith('/api/apps/')) {
      response =
        request.method === 'PUT'
          ? await putApp(request, env, pathname)
          : methodNotAllowed('PUT');
    } else if (pathname.startsWith('/api/notebooks/')) {
      const parts = pathname.slice('/api/notebooks/'.length).split('/');
      const rawId = parts[0] ?? '';
      const action = parts[1] ?? '';
      let id: string;
      try {
        id = decodeURIComponent(rawId);
      } catch {
        id = '';
      }
      if (parts.length !== 2 || !validId(id) || (action !== 'ws' && action !== 'state')) {
        response = json({ error: 'not found' }, 404);
      } else if (request.method !== 'GET') {
        response = methodNotAllowed('GET');
      } else if (!env.NOTEBOOK_ROOMS) {
        if (action === 'state') {
          const obj = await env.BUCKET.get(`apps/${id}/notebook.json`);
          if (!obj?.body) {
            response = json({ error: 'not found' }, 404);
          } else {
            const spec = await new Response(obj.body).json();
            response = json({ revision: 0, spec, peers: [] });
          }
        } else {
          response = json({ error: 'collaborative rooms unavailable' }, 503);
        }
      } else {
        const stub = env.NOTEBOOK_ROOMS.get(env.NOTEBOOK_ROOMS.idFromName(id));
        const forwardUrl = new URL(request.url);
        forwardUrl.searchParams.set('appId', id);
        response = await stub.fetch(new Request(forwardUrl.toString(), request));
      }
    } else if (pathname.startsWith('/api/books/')) {
      response = await proxyBook(request, env, pathname);
    } else if (pathname.startsWith('/api/channels/')) {
      const channelId = pathname.slice('/api/channels/'.length);
      if (channelId.includes('/') || channelId === '') {
        response = json({ error: 'not found' }, 404);
      } else if (request.method === 'GET' || request.method === 'HEAD') {
        response = await getChannel(env, channelId);
      } else if (request.method === 'PUT') {
        response = await putChannel(request, env, channelId);
      } else {
        response = methodNotAllowed('GET, HEAD, PUT');
      }
    } else {
      response = json({ error: 'not found' }, 404);
    }
    return request.method === 'HEAD' ? withoutBody(response) : response;
  } catch (error) {
    console.error(
      JSON.stringify({
        message: 'worker request failed',
        path: pathname,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    const response = json({ error: 'internal error' }, 500);
    return request.method === 'HEAD' ? withoutBody(response) : response;
  }
}

import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { Envelope } from '../envelope.js';
import type { FleetConfig, ImageModels } from '../fleet/config.js';
import { formatGitHubEvent } from '../integrations/github-events.js';
import { formatLinearEvent } from '../integrations/linear-events.js';
import { formatLumaEvent } from '../integrations/luma-events.js';
import {
  MAX_PROMPT_BOOK_RENDERS,
  MAX_PROMPT_BOOK_VIDEOS,
  type PromptBookStyle,
  type PromptBookVideoResult,
  type Queue,
} from '../queue/queue.js';
import type { Route } from '../router/rules.js';
import type { ImageRenderResult } from '../tools/image.js';
import type { ParseResult } from '../tools/parse.js';
import type { VideoResult } from '../tools/video.js';
import { runHttpAsk } from './ask.js';
import { handleHookRequest, type HookDeps } from './hook.js';
import { authorized, HttpError, MAX_BODY, readBody, readJson, sendJson, type AnswerResult } from './shared.js';
import { handleSetupRequest, type SetupDeps } from './setup.js';

const MAX_WEBHOOK_BODY = 1024 * 1024;
const MAX_WEBHOOK_DELIVERIES = 1000;

export interface HttpDeps {
  token?: string;
  hook?: HookDeps;
  fleet: FleetConfig;
  answer: (e: Envelope, r: Route) => Promise<AnswerResult>;
  parse?: (url: string) => Promise<ParseResult>;
  setup?: SetupDeps;
  linearWebhook?: { secret: string; notify: (content: string) => Promise<void> };
  githubWebhook?: { secret: string; notify: (content: string) => Promise<void> };
  lumaWebhook?: { secret: string; notify: (content: string) => Promise<void> };
  activity?: {
    token?: string;
    books: Pick<
      Queue,
      | 'getPromptBook'
      | 'claimPromptBookRender'
      | 'finishPromptBookRender'
      | 'claimPromptBookVideo'
      | 'finishPromptBookVideo'
    >;
    models: ImageModels;
    render: (prompt: string, models: string | string[], style: PromptBookStyle) => Promise<ImageRenderResult>;
    postImage: (
      bot: string,
      channelId: string,
      content: string,
      image: ImageRenderResult,
    ) => Promise<void>;
    video: (prompt: string, style: PromptBookStyle) => Promise<VideoResult>;
    publishVideo: (bytes: Buffer) => Promise<{ id: string; url: string }>;
    postVideo: (bot: string, channelId: string, video: VideoResult, url: string) => Promise<void>;
    reserveVideoSlot: () => boolean;
    releaseVideoSlot: () => void;
  };
}

function validLinearSignature(body: Buffer, secret: string, signature: string | undefined): boolean {
  if (!signature || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  const provided = Buffer.from(signature, 'hex');
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

function recentLinearWebhook(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const timestamp = (payload as Record<string, unknown>).webhookTimestamp;
  return typeof timestamp === 'number' && Number.isFinite(timestamp) && Math.abs(Date.now() - timestamp) <= 60_000;
}

function rememberDelivery(delivery: string, deliveries: Set<string>, order: string[]): boolean {
  if (deliveries.has(delivery)) return false;
  deliveries.add(delivery);
  order.push(delivery);
  if (order.length > MAX_WEBHOOK_DELIVERIES) {
    const oldest = order.shift();
    if (oldest) deliveries.delete(oldest);
  }
  return true;
}

async function handleLinearWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  webhook: NonNullable<HttpDeps['linearWebhook']>,
  deliveries: Set<string>,
  deliveryOrder: string[],
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }
  const body = await readBody(req, MAX_WEBHOOK_BODY);
  const signatureHeader = req.headers['linear-signature'];
  const signature = typeof signatureHeader === 'string' ? signatureHeader : undefined;
  if (!validLinearSignature(body, webhook.secret, signature)) {
    throw new HttpError(401, 'unauthorized');
  }
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
  if (!recentLinearWebhook(payload)) throw new HttpError(401, 'unauthorized');

  const deliveryHeader = req.headers['linear-delivery'];
  const delivery = typeof deliveryHeader === 'string' && deliveryHeader ? deliveryHeader : null;
  if (delivery && !rememberDelivery(delivery, deliveries, deliveryOrder)) {
    sendJson(res, 200, { ok: true });
    return;
  }

  const content = formatLinearEvent(payload);
  sendJson(res, 200, { ok: true });
  if (content) {
    void Promise.resolve()
      .then(() => webhook.notify(content))
      .catch((error: unknown) => {
        console.error('linear webhook notify failed:', error instanceof Error ? error.message : String(error));
      });
  }
}

function validGitHubSignature(body: Buffer, secret: string, signature: string | undefined): boolean {
  if (!signature || !/^sha256=[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  const provided = Buffer.from(signature.slice('sha256='.length), 'hex');
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

async function handleGitHubWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  webhook: NonNullable<HttpDeps['githubWebhook']>,
  deliveries: Set<string>,
  deliveryOrder: string[],
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }
  const body = await readBody(req, MAX_WEBHOOK_BODY);
  const signatureHeader = req.headers['x-hub-signature-256'];
  const signature = typeof signatureHeader === 'string' ? signatureHeader : undefined;
  if (!validGitHubSignature(body, webhook.secret, signature)) {
    throw new HttpError(401, 'unauthorized');
  }
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }

  const deliveryHeader = req.headers['x-github-delivery'];
  const delivery = typeof deliveryHeader === 'string' && deliveryHeader ? deliveryHeader : null;
  if (delivery && !rememberDelivery(delivery, deliveries, deliveryOrder)) {
    sendJson(res, 200, { ok: true });
    return;
  }

  const eventHeader = req.headers['x-github-event'];
  const event = typeof eventHeader === 'string' ? eventHeader : '';
  const content = event === 'ping' ? null : formatGitHubEvent(event, payload);
  sendJson(res, 200, { ok: true });
  if (content) {
    void Promise.resolve()
      .then(() => webhook.notify(content))
      .catch((error: unknown) => {
        console.error('github webhook notify failed:', error instanceof Error ? error.message : String(error));
      });
  }
}

const LUMA_WEBHOOK_TOLERANCE_SECONDS = 300;

function validLumaSignature(body: Buffer, secret: string, signature: string | undefined, nowMs = Date.now()): boolean {
  if (!signature) return false;
  let timestamp: string | undefined;
  const v1Sigs: string[] = [];
  for (const part of signature.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === 't' && !timestamp) timestamp = value;
    else if (key === 'v1' && /^[0-9a-f]{64}$/i.test(value)) v1Sigs.push(value);
  }
  if (!timestamp || !/^\d+$/.test(timestamp) || v1Sigs.length === 0) return false;
  const tsSeconds = Number(timestamp);
  if (!Number.isFinite(tsSeconds)) return false;
  if (Math.abs(Math.floor(nowMs / 1000) - tsSeconds) > LUMA_WEBHOOK_TOLERANCE_SECONDS) return false;

  const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest();
  return v1Sigs.some((hex) => {
    const provided = Buffer.from(hex, 'hex');
    return expected.length === provided.length && timingSafeEqual(expected, provided);
  });
}

async function handleLumaWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  webhook: NonNullable<HttpDeps['lumaWebhook']>,
  deliveries: Set<string>,
  deliveryOrder: string[],
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }
  const body = await readBody(req, MAX_WEBHOOK_BODY);
  const sigHeader = req.headers['webhook-signature'];
  const signature = typeof sigHeader === 'string' ? sigHeader : undefined;
  if (!validLumaSignature(body, webhook.secret, signature)) {
    throw new HttpError(401, 'unauthorized');
  }
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }

  const deliveryHeader = req.headers['webhook-id'] ?? req.headers['x-luma-delivery'] ?? req.headers['luma-delivery'];
  const delivery = typeof deliveryHeader === 'string' && deliveryHeader ? deliveryHeader : null;
  if (delivery && !rememberDelivery(delivery, deliveries, deliveryOrder)) {
    sendJson(res, 200, { ok: true });
    return;
  }

  const content = formatLumaEvent(payload);
  sendJson(res, 200, { ok: true });
  if (content) {
    void Promise.resolve()
      .then(() => webhook.notify(content))
      .catch((error: unknown) => {
        console.error('luma webhook notify failed:', error instanceof Error ? error.message : String(error));
      });
  }
}

async function handleActivityBook(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  activity: NonNullable<HttpDeps['activity']>,
): Promise<void> {
  if (!activity.token) {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  if (!authorized(req, activity.token)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }
  const match = /^\/activity\/books\/([a-z0-9]{16,40})(?:\/(render|video))?$/.exec(pathname);
  if (!match) {
    sendJson(res, 400, { error: 'invalid book id' });
    return;
  }
  const id = match[1]!;
  const action = match[2] ?? null;
  const render = action === 'render';
  const video = action === 'video';
  if (
    (!action && req.method !== 'GET') ||
    (render && req.method !== 'POST') ||
    (video && !['GET', 'POST'].includes(req.method ?? ''))
  ) {
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }
  const tokenHeader = req.headers['x-book-token'];
  const bookToken = typeof tokenHeader === 'string' ? tokenHeader : '';

  if (!action) {
    const access = activity.books.getPromptBook(id, bookToken);
    if (access.status !== 'ok') {
      const status = access.status === 'not-found' ? 404 : access.status === 'forbidden' ? 403 : 410;
      sendJson(res, status, { error: access.status });
      return;
    }
    sendJson(res, 200, {
      prompts: access.book.prompts,
      style: access.book.style,
      medium: access.book.medium,
      renders: access.book.renders,
      remaining: Math.max(0, MAX_PROMPT_BOOK_RENDERS - access.book.renders),
      video: {
        status: access.book.videoStatus,
        index: access.book.videoIndex,
        ...(access.book.videoUrl ? { url: access.book.videoUrl } : {}),
        ...(access.book.videoModel ? { model: access.book.videoModel } : {}),
        ...(access.book.videoError ? { error: access.book.videoError } : {}),
      },
      videosRemaining: Math.max(0, MAX_PROMPT_BOOK_VIDEOS - access.book.videos),
      expiresAt: access.book.expiresAt,
    });
    return;
  }

  if (video && req.method === 'GET') {
    const access = activity.books.getPromptBook(id, bookToken);
    if (access.status !== 'ok') {
      const status = access.status === 'not-found' ? 404 : access.status === 'forbidden' ? 403 : 410;
      sendJson(res, status, { error: access.status });
      return;
    }
    sendJson(res, 200, {
      status: access.book.videoStatus,
      index: access.book.videoIndex,
      ...(access.book.videoUrl ? { url: access.book.videoUrl } : {}),
      ...(access.book.videoModel ? { model: access.book.videoModel } : {}),
      ...(access.book.videoError ? { error: access.book.videoError } : {}),
      remaining: Math.max(0, MAX_PROMPT_BOOK_VIDEOS - access.book.videos),
    });
    return;
  }

  const body = await readJson(req, 1024);
  const index =
    body !== null && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>).index
      : undefined;
  if (typeof index !== 'number' || !Number.isInteger(index)) {
    sendJson(res, 400, { error: 'invalid index' });
    return;
  }

  if (video) {
    if (!activity.reserveVideoSlot()) {
      sendJson(res, 503, { error: 'busy-fleet' });
      return;
    }
    let claim: ReturnType<typeof activity.books.claimPromptBookVideo>;
    try {
      claim = activity.books.claimPromptBookVideo(id, bookToken, index);
    } catch (error) {
      activity.releaseVideoSlot();
      throw error;
    }
    if (claim.status !== 'ok') {
      activity.releaseVideoSlot();
      const status = {
        'not-found': 404,
        forbidden: 403,
        expired: 410,
        'bad-index': 400,
        cap: 429,
        busy: 409,
      }[claim.status];
      sendJson(res, status, { error: claim.status });
      return;
    }

    sendJson(res, 202, { status: 'running' });
    void Promise.resolve().then(async () => {
      try {
        const result = await activity.video(claim.prompt, claim.book.style);
        const app = await activity.publishVideo(result.bytes);
        const publicUrl = new URL('video.mp4', app.url);
        // Activities can only load their own origin, so the card plays the clip by path.
        const url = publicUrl.pathname;
        try {
          await activity.postVideo(claim.book.bot, claim.book.channelId, result, publicUrl.toString());
        } catch (error) {
          console.error('http activity video post failed:', error instanceof Error ? error.message : String(error));
        }
        activity.books.finishPromptBookVideo(id, { url, model: result.model });
      } catch (error) {
        const failure: PromptBookVideoResult = {
          error: error instanceof Error ? error.message : String(error),
        };
        try {
          activity.books.finishPromptBookVideo(id, failure);
        } catch (finishError) {
          console.error('http activity video state failed:', finishError instanceof Error ? finishError.message : String(finishError));
        }
        console.error('http activity video failed:', failure.error);
      } finally {
        activity.releaseVideoSlot();
      }
    });
    return;
  }

  const claim = activity.books.claimPromptBookRender(id, bookToken, index);
  if (claim.status !== 'ok') {
    const status = {
      'not-found': 404,
      forbidden: 403,
      expired: 410,
      'bad-index': 400,
      cap: 429,
      busy: 409,
    }[claim.status];
    sendJson(res, status, { error: claim.status });
    return;
  }

  let image: ImageRenderResult;
  try {
    image = await activity.render(claim.prompt, activity.models[claim.book.style], claim.book.style);
  } catch (error) {
    activity.books.finishPromptBookRender(id, false);
    sendJson(res, 502, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  activity.books.finishPromptBookRender(id, true);

  let posted = true;
  try {
    await activity.postImage(
      claim.book.bot,
      claim.book.channelId,
      `Image prompt: ${claim.prompt.replace(/[\r\n]+/g, ' ').trim()} · Model: ${image.model}`,
      image,
    );
  } catch (error) {
    posted = false;
    console.error('http activity post failed:', error instanceof Error ? error.message : String(error));
  }
  sendJson(res, 200, {
    image: `data:${image.mimeType};base64,${image.bytes.toString('base64')}`,
    model: image.model,
    remaining: claim.remaining,
    posted,
  });
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  deps: HttpDeps,
  busy: Set<string>,
  linearDeliveries: Set<string>,
  linearDeliveryOrder: string[],
  githubDeliveries: Set<string>,
  githubDeliveryOrder: string[],
  lumaDeliveries: Set<string>,
  lumaDeliveryOrder: string[],
  cliScript: string | null,
): Promise<void> {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (pathname === '/cli') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
    } else if (cliScript === null) {
      sendJson(res, 404, { error: 'not found' });
    } else {
      res.writeHead(200, { 'content-type': 'text/x-shellscript; charset=utf-8' });
      res.end(cliScript);
    }
    return;
  }
  if (pathname === '/health' && req.method === 'GET') {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (pathname.startsWith('/activity/books/')) {
    if (!deps.activity) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    await handleActivityBook(req, res, pathname, deps.activity);
    return;
  }
  if (pathname === '/setup') {
    if (!deps.setup) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    await handleSetupRequest(req, res, deps.setup);
    return;
  }
  if (pathname === '/webhooks/linear') {
    if (!deps.linearWebhook) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    await handleLinearWebhook(req, res, deps.linearWebhook, linearDeliveries, linearDeliveryOrder);
    return;
  }
  if (pathname === '/webhooks/github') {
    if (!deps.githubWebhook) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    await handleGitHubWebhook(req, res, deps.githubWebhook, githubDeliveries, githubDeliveryOrder);
    return;
  }
  if (pathname === '/webhooks/luma') {
    if (!deps.lumaWebhook) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    await handleLumaWebhook(req, res, deps.lumaWebhook, lumaDeliveries, lumaDeliveryOrder);
    return;
  }
  if (pathname === '/hook') {
    await handleHookRequest(
      req,
      res,
      deps.hook,
      { fleet: deps.fleet, answer: deps.answer, ...(deps.parse ? { parse: deps.parse } : {}) },
      busy,
    );
    return;
  }
  if (pathname !== '/ask') {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }
  if (!deps.token) {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  if (!authorized(req, deps.token)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }

  const body = await readJson(req, MAX_BODY);
  let answer: AnswerResult;
  try {
    answer = await runHttpAsk(body, deps, busy);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    console.error('http /ask failed:', error instanceof Error ? error.message : String(error));
    sendJson(res, 500, { error: 'run failed' });
    return;
  }
  sendJson(res, 200, { reply: answer.text, ...(answer.app ? { app: answer.app } : {}) });
}

export function createHttpServer(deps: HttpDeps): Server {
  const busy = new Set<string>();
  const linearDeliveries = new Set<string>();
  const linearDeliveryOrder: string[] = [];
  const githubDeliveries = new Set<string>();
  const githubDeliveryOrder: string[] = [];
  const lumaDeliveries = new Set<string>();
  const lumaDeliveryOrder: string[] = [];
  let cliScript: string | null;
  try {
    cliScript = readFileSync(fileURLToPath(new URL('../../bin/disco', import.meta.url)), 'utf8');
  } catch {
    cliScript = null;
  }
  return createServer((req, res) => {
    void handle(
      req,
      res,
      deps,
      busy,
      linearDeliveries,
      linearDeliveryOrder,
      githubDeliveries,
      githubDeliveryOrder,
      lumaDeliveries,
      lumaDeliveryOrder,
      cliScript,
    ).catch((error: unknown) => {
      if (res.headersSent || res.destroyed) return;
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message });
      } else {
        sendJson(res, 500, { error: 'internal server error' });
      }
    });
  });
}

export { HttpError, httpEnvelope } from './shared.js';
export type { AnswerResult } from './shared.js';

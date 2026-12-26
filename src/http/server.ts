import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Envelope } from '../envelope.js';
import type { FleetConfig } from '../fleet/config.js';
import { formatGitHubEvent } from '../integrations/github-events.js';
import { formatLinearEvent } from '../integrations/linear-events.js';
import { route, type Route } from '../router/rules.js';
import { handleSetupRequest, type SetupDeps } from './setup.js';

const MAX_BODY = 64 * 1024;
const MAX_WEBHOOK_BODY = 1024 * 1024;
const MAX_WEBHOOK_DELIVERIES = 1000;

export interface HttpDeps {
  token: string;
  fleet: FleetConfig;
  answer: (e: Envelope, r: Route) => Promise<AnswerResult>;
  setup?: SetupDeps;
  linearWebhook?: { secret: string; notify: (content: string) => Promise<void> };
  githubWebhook?: { secret: string; notify: (content: string) => Promise<void> };
}

export interface AnswerResult {
  text: string;
  app?: { id: string; url: string };
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export function httpEnvelope(body: unknown, fleet: FleetConfig): Envelope {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'invalid body');
  }
  const input = body as Record<string, unknown>;
  const text = input.text;
  if (typeof text !== 'string' || text.trim().length === 0 || text.length > 8000) {
    throw new HttpError(400, 'text must be a non-empty string of at most 8000 characters');
  }
  const session = input.session === undefined ? 'default' : input.session;
  if (typeof session !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(session)) {
    throw new HttpError(400, 'invalid session');
  }
  const bot = input.bot === undefined ? fleet.bots[0]?.name : input.bot;
  if (typeof bot !== 'string' || !fleet.bots.some((candidate) => candidate.name === bot)) {
    throw new HttpError(400, 'unknown bot');
  }
  const channelId = `http-${session}`;
  return {
    id: `http-${session}-${Date.now()}`,
    bot,
    guildId: null,
    channelId,
    parentChannelId: channelId,
    threadId: null,
    userId: 'http',
    userName: 'http',
    text,
    attachments: [],
    hops: 0,
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer | string) => {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += data.length;
      if (size > max) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) {
        chunks.push(data);
      }
    });
    req.on('error', reject);
    req.on('aborted', () => reject(new HttpError(400, 'request aborted')));
    req.on('end', () => {
      if (tooLarge) {
        reject(new HttpError(413, 'body too large'));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
  });
}

async function readJson(req: IncomingMessage, max: number): Promise<unknown> {
  const body = await readBody(req, max);
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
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

function authorized(req: IncomingMessage, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`);
  const provided = Buffer.from(req.headers.authorization ?? '');
  return provided.length === expected.length && timingSafeEqual(provided, expected);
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
): Promise<void> {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (pathname === '/health' && req.method === 'GET') {
    sendJson(res, 200, { ok: true });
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
  if (pathname !== '/ask') {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }
  if (!authorized(req, deps.token)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }

  const envelope = httpEnvelope(await readJson(req, MAX_BODY), deps.fleet);
  const routed = route(envelope, deps.fleet, true);
  if (!routed) throw new HttpError(400, 'unknown bot');
  const session = envelope.channelId.slice('http-'.length);
  const key = `${envelope.bot}:${session}`;
  if (busy.has(key)) {
    sendJson(res, 409, { error: 'busy' });
    return;
  }
  busy.add(key);
  try {
    let answer: AnswerResult;
    try {
      answer = await deps.answer(envelope, routed);
    } catch (error) {
      console.error('http /ask failed:', error instanceof Error ? error.message : String(error));
      sendJson(res, 500, { error: 'run failed' });
      return;
    }
    sendJson(res, 200, { reply: answer.text, ...(answer.app ? { app: answer.app } : {}) });
  } finally {
    busy.delete(key);
  }
}

export function createHttpServer(deps: HttpDeps): Server {
  const busy = new Set<string>();
  const linearDeliveries = new Set<string>();
  const linearDeliveryOrder: string[] = [];
  const githubDeliveries = new Set<string>();
  const githubDeliveryOrder: string[] = [];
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

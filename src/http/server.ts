import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Envelope } from '../envelope.js';
import type { FleetConfig } from '../fleet/config.js';
import { route, type Route } from '../router/rules.js';
import { handleSetupRequest, type SetupDeps } from './setup.js';

const MAX_BODY = 64 * 1024;

export interface HttpDeps {
  token: string;
  fleet: FleetConfig;
  answer: (e: Envelope, r: Route) => Promise<AnswerResult>;
  setup?: SetupDeps;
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

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer | string) => {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += data.length;
      if (size > MAX_BODY) {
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
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'invalid JSON'));
      }
    });
  });
}

function authorized(req: IncomingMessage, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`);
  const provided = Buffer.from(req.headers.authorization ?? '');
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

async function handle(req: IncomingMessage, res: ServerResponse, deps: HttpDeps, busy: Set<string>): Promise<void> {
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

  const envelope = httpEnvelope(await readJson(req), deps.fleet);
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
  return createServer((req, res) => {
    void handle(req, res, deps, busy).catch((error: unknown) => {
      if (res.headersSent || res.destroyed) return;
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message });
      } else {
        sendJson(res, 500, { error: 'internal server error' });
      }
    });
  });
}

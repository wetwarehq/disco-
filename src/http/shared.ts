import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Envelope } from '../envelope.js';
import type { FleetConfig } from '../fleet/config.js';

export const MAX_BODY = 64 * 1024;

export interface AnswerResult {
  text: string;
  app?: { id: string; url: string };
  context?: Envelope['context'];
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

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

export function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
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

export async function readJson(req: IncomingMessage, max: number): Promise<unknown> {
  const body = await readBody(req, max);
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

export function authorized(req: IncomingMessage, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`);
  const provided = Buffer.from(req.headers.authorization ?? '');
  return provided.length === expected.length && timingSafeEqual(expected, provided);
}

import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { HostAssertion, HostCredential } from '../host/client.js';
import { hostEnrollmentChallenge, hostRequestChallenge } from '../host/challenge.js';
import { HostError, type HostService } from '../host/service.js';
import { authorized, HttpError, readJson, sendJson } from './shared.js';

const MAX_HOST_BODY = 16 * 1024;
const MAX_CLIENT_REQUESTS_PER_MINUTE = 60;
const MAX_TOTAL_REQUESTS_PER_MINUTE = 300;
const RATE_WINDOW_MS = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class ActivityHostRateLimit {
  private readonly requests = new Map<string, number[]>();

  constructor(private readonly now: () => number = Date.now) {}

  take(client: string): boolean {
    const now = this.now();
    let total = 0;
    for (const [key, times] of this.requests) {
      const live = times.filter((at) => now - at < RATE_WINDOW_MS);
      if (live.length > 0) this.requests.set(key, live);
      else this.requests.delete(key);
      total += live.length;
    }
    const recent = this.requests.get(client) ?? [];
    if (recent.length >= MAX_CLIENT_REQUESTS_PER_MINUTE || total >= MAX_TOTAL_REQUESTS_PER_MINUTE) return false;
    this.requests.set(client, [...recent, now]);
    return true;
  }
}

export interface ActivityHostDeps {
  host: HostService;
  rateLimit: ActivityHostRateLimit;
  token: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clientAddress(req: IncomingMessage): string {
  const header = req.headers['x-client-ip'];
  return typeof header === 'string' && header ? header : req.socket.remoteAddress ?? '';
}

function respondError(res: ServerResponse, error: unknown): void {
  if (error instanceof HostError) {
    sendJson(res, error.status, { error: error.message });
  } else if (error instanceof HttpError) {
    sendJson(res, error.status, { error: error.message });
  } else {
    sendJson(res, 502, { error: 'host runner unavailable' });
  }
}

export async function handleActivityHostRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  deps: ActivityHostDeps | undefined,
): Promise<void> {
  if (!deps) {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  if (!authorized(req, deps.token)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }
  if (!deps.rateLimit.take(clientAddress(req))) {
    sendJson(res, 429, { error: 'too many requests' });
    return;
  }

  const requestMatch = /^\/activity\/host\/requests\/([0-9a-f-]{36})$/.exec(pathname);
  if (req.method === 'GET' && requestMatch) {
    const id = requestMatch[1]!;
    if (!UUID.test(id)) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    const record = deps.host.get(id);
    if (!record) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    try {
      const credentialIds = await deps.host.runnerStatus();
      sendJson(res, 200, {
        id: record.id,
        command: record.command,
        keys: record.keys,
        status: record.status,
        expiresAt: record.expiresAt,
        challenge: hostRequestChallenge(record),
        rpId: deps.host.rpId,
        credentialIds,
        ...(record.result ? { result: record.result } : {}),
      });
    } catch {
      sendJson(res, 502, { error: 'host runner unavailable' });
    }
    return;
  }

  const approveMatch = /^\/activity\/host\/requests\/([0-9a-f-]{36})\/approve$/.exec(pathname);
  if (req.method === 'POST' && approveMatch) {
    if (!UUID.test(approveMatch[1]!)) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    try {
      const body = await readJson(req, MAX_HOST_BODY);
      if (!isRecord(body)) {
        sendJson(res, 400, { error: 'invalid assertion' });
        return;
      }
      const record = await deps.host.approveWithPasskey(approveMatch[1]!, body as unknown as HostAssertion);
      sendJson(res, 200, { status: record.status, result: record.result });
    } catch (error) {
      respondError(res, error);
    }
    return;
  }

  if (pathname === '/activity/host/enroll/start' && req.method === 'POST') {
    try {
      const body = await readJson(req, MAX_HOST_BODY);
      if (!isRecord(body) || typeof body.token !== 'string') {
        sendJson(res, 400, { error: 'invalid setup token' });
        return;
      }
      deps.host.validateEnrollToken(body.token);
      const credentialIds = await deps.host.runnerStatus();
      sendJson(res, 200, {
        rpId: deps.host.rpId,
        challenge: hostEnrollmentChallenge(body.token),
        credentialIds,
        user: {
          id: createHash('sha256').update('disco-host', 'utf8').digest('base64url'),
          name: 'disco host',
        },
      });
    } catch (error) {
      respondError(res, error);
    }
    return;
  }

  if (pathname === '/activity/host/enroll' && req.method === 'POST') {
    try {
      const body = await readJson(req, MAX_HOST_BODY);
      if (!isRecord(body) || typeof body.token !== 'string' || !isRecord(body.credential)) {
        sendJson(res, 400, { error: 'invalid enrollment request' });
        return;
      }
      const credential = {
        ...body.credential,
        challenge: hostEnrollmentChallenge(body.token),
      } as unknown as HostCredential;
      const approval = isRecord(body.approval) ? (body.approval as unknown as HostAssertion) : undefined;
      const credentialIds = await deps.host.enroll(body.token, credential, approval);
      sendJson(res, 200, { credentialIds });
    } catch (error) {
      respondError(res, error);
    }
    return;
  }

  if (
    (pathname.startsWith('/activity/host/requests/') && req.method !== 'GET') ||
    (pathname.startsWith('/activity/host/enroll') && req.method !== 'POST')
  ) {
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }
  sendJson(res, 404, { error: 'not found' });
}

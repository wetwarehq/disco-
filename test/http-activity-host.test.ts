import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseFleet } from '../src/fleet/config.js';
import {
  ActivityHostRateLimit,
  type ActivityHostDeps,
} from '../src/http/activity-host.js';
import { createHttpServer } from '../src/http/server.js';
import { HostRunnerError, type HostRunner } from '../src/host/client.js';
import { hostEnrollmentChallenge, hostRequestChallenge } from '../src/host/challenge.js';
import { HostService } from '../src/host/service.js';

const USER = '123456789012345678';
const TOKEN = 'activity-token';
const RESULT = { code: 0, signal: null, timedOut: false, truncated: false, output: 'root output' };
const ASSERTION = {
  credentialId: 'credential-id',
  authenticatorData: 'authenticator-data',
  clientDataJSON: 'client-data',
  signature: 'signature',
};
const fleet = parseFleet({
  bots: [{ name: 'disco', tokenEnv: 'DISCORD_TOKEN_DISCO', role: '', channels: [] }],
});
const servers: Server[] = [];

function createHost(runner: HostRunner) {
  return new HostService([USER], {
    runner,
    getEnv: () => undefined,
    origin: 'https://host.test',
    rpId: 'host.test',
    log: () => {},
  });
}

async function listen(activityHost?: ActivityHostDeps) {
  const server = createHttpServer({
    fleet,
    answer: async () => ({ text: 'unused' }),
    ...(activityHost ? { activityHost } : {}),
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
  return `http://127.0.0.1:${address.port}`;
}

function hostDeps(host: HostService): ActivityHostDeps {
  return { host, rateLimit: new ActivityHostRateLimit(), token: TOKEN };
}

function authorizedFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${TOKEN}`);
  return fetch(input, { ...init, headers });
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('Activity host endpoints', () => {
  it('returns an approval challenge and executes an assertion-approved command', async () => {
    const runner: HostRunner = {
      status: vi.fn(async () => ['credential-id']),
      run: vi.fn(async () => RESULT),
      enroll: vi.fn(async () => ['credential-id']),
    };
    const host = createHost(runner);
    const request = host.request('id', [], 'bot', '42');
    const url = await listen(hostDeps(host));
    const view = await authorizedFetch(`${url}/activity/host/requests/${request.id}`);
    expect(view.status).toBe(200);
    expect(await view.json()).toEqual({
      id: request.id,
      command: 'id',
      keys: [],
      status: 'pending',
      expiresAt: request.expiresAt,
      challenge: hostRequestChallenge(request),
      rpId: 'host.test',
      credentialIds: ['credential-id'],
    });

    const approval = await authorizedFetch(`${url}/activity/host/requests/${request.id}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ASSERTION),
    });
    expect(approval.status).toBe(200);
    expect(await approval.json()).toEqual({ status: 'done', result: RESULT });
    expect(runner.run).toHaveBeenCalledWith(
      { id: request.id, command: 'id', keys: [], expiresAt: request.expiresAt },
      {},
      ASSERTION,
    );

    const reused = await authorizedFetch(`${url}/activity/host/requests/${request.id}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ASSERTION),
    });
    expect(reused.status).toBe(409);
  });

  it('maps missing, expired, and invalid passkey approvals to HTTP statuses', async () => {
    const runner: HostRunner = {
      status: vi.fn(async () => []),
      run: vi.fn(async () => {
        throw new HostRunnerError('passkey assertion was not accepted', 'unauthorized');
      }),
      enroll: vi.fn(async () => []),
    };
    const host = createHost(runner);
    const request = host.request('true', [], 'bot');
    let now = request.expiresAt;
    const expiringHost = new HostService([USER], {
      runner,
      getEnv: () => undefined,
      now: () => now,
      log: () => {},
    });
    const expired = expiringHost.request('true', [], 'bot');
    now = expired.expiresAt;
    const url = await listen(hostDeps(host));
    const notFound = await authorizedFetch(`${url}/activity/host/requests/00000000-0000-4000-8000-000000000000/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ASSERTION),
    });
    expect(notFound.status).toBe(404);

    const unauthorized = await authorizedFetch(`${url}/activity/host/requests/${request.id}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ASSERTION),
    });
    expect(unauthorized.status).toBe(401);
    expect(host.get(request.id)?.status).toBe('pending');

    const expiredUrl = await listen(hostDeps(expiringHost));
    const expiredResponse = await authorizedFetch(`${expiredUrl}/activity/host/requests/${expired.id}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ASSERTION),
    });
    expect(expiredResponse.status).toBe(410);
  });

  it('starts and completes enrollment while replacing the client challenge', async () => {
    const runner: HostRunner = {
      status: vi.fn(async () => []),
      run: vi.fn(async () => RESULT),
      enroll: vi.fn(async () => ['new-credential']),
    };
    const host = createHost(runner);
    const token = host.issueEnrollToken(USER);
    const url = await listen(hostDeps(host));
    const start = await authorizedFetch(`${url}/activity/host/enroll/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    const startValue = (await start.json()) as {
      rpId: string;
      challenge: string;
      credentialIds: string[];
      user: { id: string; name: string };
    };
    expect(start.status).toBe(200);
    expect(startValue).toMatchObject({
      rpId: 'host.test',
      challenge: hostEnrollmentChallenge(token),
      credentialIds: [],
      user: { name: 'disco host' },
    });

    const credential = {
      id: 'new-credential',
      publicKey: 'public-key',
      alg: -7,
      clientDataJSON: 'client-data',
      authenticatorData: 'authenticator-data',
      challenge: 'attacker-challenge',
    };
    const enrolled = await authorizedFetch(`${url}/activity/host/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, credential }),
    });
    expect(enrolled.status).toBe(200);
    expect(await enrolled.json()).toEqual({ credentialIds: ['new-credential'] });
    expect(runner.enroll).toHaveBeenCalledWith(
      { ...credential, challenge: hostEnrollmentChallenge(token) },
      undefined,
    );
  });

  it('returns 404 without host configuration and caps JSON requests at 16 KiB', async () => {
    const withoutHost = await listen();
    const unavailable = await authorizedFetch(`${withoutHost}/activity/host/enroll/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(unavailable.status).toBe(404);

    const host = createHost({
      status: vi.fn(async () => []),
      run: vi.fn(async () => RESULT),
      enroll: vi.fn(async () => []),
    });
    const withHost = await listen(hostDeps(host));
    const oversized = await authorizedFetch(`${withHost}/activity/host/enroll/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'x'.repeat(17 * 1024) }),
    });
    expect(oversized.status).toBe(413);
  });

  it('rejects missing and wrong bearer tokens before calling the host service or rate limiter', async () => {
    const runner: HostRunner = {
      status: vi.fn(async () => ['credential-id']),
      run: vi.fn(async () => RESULT),
      enroll: vi.fn(async () => []),
    };
    const host = createHost(runner);
    const request = host.request('id', [], 'bot');
    const get = vi.spyOn(host, 'get');
    const rateLimit = new ActivityHostRateLimit();
    const take = vi.spyOn(rateLimit, 'take');
    const url = await listen({ host, rateLimit, token: TOKEN });

    const missing = await fetch(`${url}/activity/host/requests/${request.id}`);
    const wrong = await fetch(`${url}/activity/host/requests/${request.id}`, {
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(get).not.toHaveBeenCalled();
    expect(runner.status).not.toHaveBeenCalled();
    expect(take).not.toHaveBeenCalled();
  });

  it('limits each client independently without a global request cap', () => {
    const rateLimit = new ActivityHostRateLimit(() => 0);
    for (let index = 0; index < 301; index += 1) {
      expect(rateLimit.take(`client-${index}`)).toBe(true);
    }
    for (let index = 0; index < 60; index += 1) {
      expect(rateLimit.take('repeated-client')).toBe(true);
    }
    expect(rateLimit.take('repeated-client')).toBe(false);
  });
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseFleet } from '../src/fleet/config.js';
import { createHttpServer } from '../src/http/server.js';
import type { OpenBaoConfig } from '../src/keystore/openbao.js';
import { fingerprint } from '../src/keystore/master.js';
import { runCliAsync } from '../src/keystore/cli.js';
import { generateKeys, KEM, MASTER_KEM, open, seal, type SealedRecord } from '../src/keystore/seal.js';

const httpToken = 'http-test-token';
const hookToken = 'hook-test-token';
const fleet = parseFleet({
  bots: [{ name: 'a', tokenEnv: 'TOKEN', role: 'builder', channels: [] }],
  defaults: { specbases: [] },
});
const servers: Server[] = [];
const directories: string[] = [];

function tempDir(): string {
  const path = mkdtempSync(join(tmpdir(), 'disco-http-secrets-'));
  directories.push(path);
  return path;
}

async function startServer(deps: Parameters<typeof createHttpServer>[0]) {
  const server = createHttpServer(deps);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function createHarness() {
  const keys = generateKeys(MASTER_KEM);
  const privateKeyPath = join(tempDir(), 'private.key');
  writeFileSync(privateKeyPath, keys.privateKey, { mode: 0o400 });
  const records = new Map<string, { record: SealedRecord; version: number }>();
  const writes: { name: string; body: Record<string, unknown> }[] = [];
  const casConflicts = new Set<string>();
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    if (url.pathname === '/v1/auth/approle/login' && method === 'POST') {
      return Response.json({ auth: { client_token: 'openbao-test-token' } });
    }
    if (url.pathname === '/v1/secret/data/disco/_meta' && method === 'GET') {
      return Response.json({
        data: { data: { v: 1, publicKey: keys.publicKey }, metadata: { version: 1 } },
      });
    }
    if (url.pathname === '/v1/secret/metadata/disco' && url.searchParams.get('list') === 'true') {
      return Response.json({ data: { keys: [...records.keys(), '_meta'] } });
    }
    const match = /^\/v1\/secret\/data\/disco\/([A-Z][A-Z0-9_]*)$/.exec(url.pathname);
    if (match) {
      const name = match[1]!;
      if (method === 'GET') {
        const current = records.get(name);
        if (!current) return Response.json({ errors: ['not found'] }, { status: 404 });
        return Response.json({
          data: { data: { v: 1, record: current.record }, metadata: { version: current.version } },
        });
      }
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          options?: { cas?: number };
          data: { record: SealedRecord };
        };
        writes.push({ name, body });
        if (body.options?.cas === 0 && casConflicts.has(name)) {
          return Response.json({ errors: ['check-and-set parameter did not match the current version'] }, { status: 400 });
        }
        const current = records.get(name);
        const version = (current?.version ?? 0) + 1;
        records.set(name, { record: body.data.record, version });
        return Response.json({ data: { version } });
      }
    }
    return Response.json({ errors: ['not found'] }, { status: 404 });
  };
  const openbao: OpenBaoConfig = {
    addr: 'http://openbao.test',
    mount: 'secret',
    path: 'disco',
    roleId: 'role-id',
    secretId: 'secret-id',
    fetchImpl,
  };
  return { keys, privateKeyPath, records, writes, casConflicts, openbao };
}

async function listenWithSecrets(harness: ReturnType<typeof createHarness>, log?: (msg: string, extra: object) => void) {
  return startServer({
    token: httpToken,
    fleet,
    answer: async () => ({ text: 'unused' }),
    secrets: {
      tokens: [httpToken, hookToken],
      openbao: harness.openbao,
      privateKeyPath: harness.privateKeyPath,
      ...(log ? { log } : {}),
    },
  });
}

async function postSecret(
  url: string,
  body: unknown,
  auth: string | false = httpToken,
): Promise<Response> {
  return fetch(`${url}/api/secrets`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(auth ? { authorization: `Bearer ${auth}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('sealed secrets HTTP API', () => {
  it('serves the public key without auth and includes its fingerprint', async () => {
    const harness = createHarness();
    const url = await listenWithSecrets(harness);
    const response = await fetch(`${url}/api/secrets/pubkey`);
    const body = (await response.json()) as { publicKey: unknown; kem: string; fingerprint: string };
    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      publicKey: harness.keys.publicKey,
      kem: MASTER_KEM,
      fingerprint: fingerprint(harness.keys.publicKey),
    });
  });

  it('rejects unauthenticated writes, plaintext fields, and protected names', async () => {
    const harness = createHarness();
    const url = await listenWithSecrets(harness);
    const record = seal(harness.keys.publicKey, 'SAMPLE_SECRET', 'do not expose');
    expect((await postSecret(url, { name: 'SAMPLE_SECRET', record }, false)).status).toBe(401);
    const plaintext = await postSecret(url, { name: 'SAMPLE_SECRET', record, value: 'plaintext' });
    expect(plaintext.status).toBe(400);
    expect(await plaintext.json()).toEqual({
      error: 'send a sealed record; seal client-side with GET /api/secrets/pubkey',
    });
    for (const name of ['HTTP_TOKEN', 'HOOK_TOKEN', 'DISCORD_TOKEN_DISCO']) {
      const response = await postSecret(url, { name, record: seal(harness.keys.publicKey, name, 'value') });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'protected secret' });
    }
  });

  it('accepts the hook token and rejects unrelated bearer tokens', async () => {
    const harness = createHarness();
    const url = await listenWithSecrets(harness);
    const accepted = await fetch(`${url}/api/secrets`, {
      headers: { authorization: `Bearer ${hookToken}` },
    });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ names: [] });
    const rejected = await fetch(`${url}/api/secrets`, {
      headers: { authorization: 'Bearer unrelated-token' },
    });
    expect(rejected.status).toBe(401);
  });

  it('rejects records sealed under another name and a mismatched KEM without writing', async () => {
    const harness = createHarness();
    const url = await listenWithSecrets(harness);
    const wrongNameRecord = seal(harness.keys.publicKey, 'OTHER_NAME', 'value');
    const wrongName = await postSecret(url, { name: 'TARGET_NAME', record: wrongNameRecord });
    expect(wrongName.status).toBe(400);
    expect(await wrongName.json()).toEqual({ error: 'record does not open for this name' });
    const wrongKem = await postSecret(url, {
      name: 'TARGET_NAME',
      record: seal(generateKeys(KEM).publicKey, 'TARGET_NAME', 'value'),
    });
    expect(wrongKem.status).toBe(400);
    expect(harness.writes).toHaveLength(0);
  });

  it('requires overwrite for an existing name, then writes sealed records verbatim', async () => {
    const harness = createHarness();
    const oldRecord = seal(harness.keys.publicKey, 'EXAMPLE_KEY', 'old');
    harness.records.set('EXAMPLE_KEY', { record: oldRecord, version: 1 });
    const log = vi.fn();
    const url = await listenWithSecrets(harness, log);
    const newRecord = seal(harness.keys.publicKey, 'EXAMPLE_KEY', 'new');
    const conflict = await postSecret(url, { name: 'EXAMPLE_KEY', record: newRecord });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: 'exists; pass overwrite: true' });

    const overwritten = await postSecret(url, { name: 'EXAMPLE_KEY', record: newRecord, overwrite: true });
    expect(overwritten.status).toBe(200);
    expect(harness.writes.at(-1)?.body).toEqual({ data: { v: 1, record: newRecord } });
    expect(log).toHaveBeenCalledWith('secret stored', { name: 'EXAMPLE_KEY', created: false });
    const createdRecord = seal(harness.keys.publicKey, 'NEW_SECRET', 'new value');
    const created = await postSecret(url, { name: 'NEW_SECRET', record: createdRecord });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      ok: true,
      name: 'NEW_SECRET',
      created: true,
      restartRequired: true,
    });
    expect(harness.writes.at(-1)?.body).toEqual({
      options: { cas: 0 },
      data: { v: 1, record: createdRecord },
    });
    expect(log).toHaveBeenLastCalledWith('secret stored', { name: 'NEW_SECRET', created: true });
  });

  it('maps an OpenBao create-only CAS conflict to 409', async () => {
    const harness = createHarness();
    harness.casConflicts.add('CAS_RACE');
    const url = await listenWithSecrets(harness);
    const record = seal(harness.keys.publicKey, 'CAS_RACE', 'value');
    const response = await postSecret(url, { name: 'CAS_RACE', record });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'exists; pass overwrite: true' });
    expect(harness.writes.at(-1)?.body).toEqual({
      options: { cas: 0 },
      data: { v: 1, record },
    });
  });

  it('lists only secret names with bearer auth and hides routes without dependencies', async () => {
    const harness = createHarness();
    harness.records.set('VISIBLE_NAME', { record: seal(harness.keys.publicKey, 'VISIBLE_NAME', 'secret'), version: 1 });
    const url = await listenWithSecrets(harness);
    const noAuth = await fetch(`${url}/api/secrets`);
    expect(noAuth.status).toBe(401);
    const response = await fetch(`${url}/api/secrets`, { headers: { authorization: `Bearer ${httpToken}` } });
    expect(response.status).toBe(200);
    const listed = await response.json();
    expect(listed).toEqual({ names: ['VISIBLE_NAME'] });
    expect(JSON.stringify(listed)).not.toContain('secret');

    const unconfigured = await startServer({ fleet, answer: async () => ({ text: 'unused' }) });
    expect((await fetch(`${unconfigured}/api/secrets`)).status).toBe(404);
    expect((await fetch(`${unconfigured}/api/secrets/pubkey`)).status).toBe(404);
  });

  it('prefers HTTP_TOKEN when pushing and never prints plaintext', async () => {
    const keys = generateKeys(MASTER_KEM);
    const requests: { url: string; init?: RequestInit }[] = [];
    let posted: { name: string; record: SealedRecord } | undefined;
    const stdout: string[] = [];
    await runCliAsync(['push', 'CLI_SECRET', '--url', 'http://localhost:8787/', '--overwrite'], {
      env: { HTTP_TOKEN: 'http-cli-token', DISCO_HOOK_TOKEN: 'hook-cli-token' },
      readStdin: () => 'private-value\n\n',
      stdout: (text) => stdout.push(text),
      fetchImpl: async (input, init) => {
        const url = String(input);
        requests.push({ url, init });
        if (url.endsWith('/api/secrets/pubkey')) return Response.json({ publicKey: keys.publicKey });
        posted = JSON.parse(String(init?.body)) as { name: string; record: SealedRecord };
        return Response.json({ ok: true, name: posted.name, created: true, restartRequired: true }, { status: 201 });
      },
    });
    expect(requests).toHaveLength(2);
    expect(new Headers(requests[0]?.init?.headers).get('authorization')).toBeNull();
    expect(new Headers(requests[1]?.init?.headers).get('authorization')).toBe('Bearer http-cli-token');
    expect(posted?.name).toBe('CLI_SECRET');
    expect(open(keys.privateKey, 'CLI_SECRET', posted!.record)).toBe('private-value');
    expect(stdout[0]).toContain('CLI_SECRET');
    expect(stdout[0]).not.toContain('private-value');
  });

  it('rejects cleartext remote URLs for push', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ publicKey: generateKeys(MASTER_KEM).publicKey }));
    await expect(
      runCliAsync(['push', 'CLI_SECRET', '--url', 'http://disco.example'], {
        env: { HTTP_TOKEN: 'http-cli-token' },
        readStdin: () => 'value',
        fetchImpl,
      }),
    ).rejects.toThrow('push requires https (http is only allowed for localhost)');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

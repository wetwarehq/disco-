import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { seal as browserSeal } from '../apps/worker/src/seal.js';
import { parseFleet } from '../src/fleet/config.js';
import { KeySessions } from '../src/http/activity-keys.js';
import { createHttpServer } from '../src/http/server.js';
import { generateKeys, KEM, MASTER_KEM, open, type SealedRecord } from '../src/keystore/seal.js';

const TOKEN = 'activity-token';
const OWNER = '111';
const base = { bots: [{ name: 'a', tokenEnv: 'TOKEN', role: 'builder', channels: [] }], defaults: { specbases: [] } };
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function harness(options: {
  userId?: string;
  exchangeOk?: boolean;
  now?: () => number;
  storeNames?: ReadonlySet<string>;
  onStored?: (name: string) => 'scheduled' | 'manual';
} = {}) {
  const keys = generateKeys(MASTER_KEM);
  const directory = mkdtempSync(join(tmpdir(), 'disco-activity-keys-'));
  const privateKeyPath = join(directory, 'private.key');
  writeFileSync(privateKeyPath, keys.privateKey, { mode: 0o400 });
  const records = new Map<string, SealedRecord>();
  const openbaoFetch: typeof fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith('/_meta')) {
      return Response.json({ data: { data: { v: 1, publicKey: keys.publicKey }, metadata: { version: 1 } } });
    }
    const name = pathname.split('/').at(-1)!;
    if (init?.method === 'POST') {
      records.set(name, (JSON.parse(String(init.body)) as { data: { record: SealedRecord } }).data.record);
      return Response.json({ data: { version: 1 } });
    }
    const record = records.get(name);
    return record
      ? Response.json({ data: { data: { v: 1, record }, metadata: { version: 1 } } })
      : Response.json({ errors: [] }, { status: 404 });
  };
  const discordFetch = vi.fn<typeof fetch>(async (input) =>
    String(input).endsWith('/oauth2/token')
      ? Response.json({ access_token: 'user-token' }, { status: options.exchangeOk === false ? 400 : 200 })
      : Response.json({ id: options.userId ?? OWNER }),
  );
  const log = vi.fn();
  const server: Server = createHttpServer({
    fleet: parseFleet(base),
    answer: vi.fn(),
    activityKeys: {
      token: TOKEN,
      clientId: '42',
      clientSecret: 'client-secret',
      allowedUsers: [OWNER],
      openbao: { addr: 'http://openbao.test', mount: 'secret', path: 'disco', token: 'bao' },
      privateKeyPath,
      sessions: new KeySessions(options.now),
      storeNames: options.storeNames ?? new Set(),
      ...(options.onStored ? { onStored: options.onStored } : {}),
      fetchImpl: discordFetch,
      log,
    },
  });
  vi.stubGlobal('fetch', ((input, init) =>
    String(input).startsWith('http://openbao.test') ? openbaoFetch(input, init) : realFetch(input, init)) as typeof fetch);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    server.close();
    rmSync(directory, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    realFetch(`${url}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const login = async () => {
    const response = await post('/activity/keys/session', { code: 'code' });
    return (await response.json()) as { session: string; publicKey: typeof keys.publicKey };
  };
  const save = async (session: string, name: string, value: string, extra: object = {}) =>
    post('/activity/keys', { name, record: await browserSeal(keys.publicKey, name, value), ...extra }, { 'x-key-session': session });
  return { keys, records, discordFetch, log, post, login, save };
}

const realFetch = globalThis.fetch;

describe('browser seal', () => {
  it.each([KEM, MASTER_KEM])('opens with the server key for %s', async (kem) => {
    const { publicKey, privateKey } = generateKeys(kem);
    const record = await browserSeal(publicKey, 'EXA_API_KEY', 'sk-ключ');
    expect(open(privateKey, 'EXA_API_KEY', record)).toBe('sk-ключ');
    expect(() => open(privateKey, 'OTHER_API_KEY', record)).toThrow();
  });
});

describe('activity keys', () => {
  it('saves a sealed key for an allowlisted Discord user', async () => {
    const h = await harness();
    const { session, publicKey } = await h.login();
    expect(publicKey).toEqual(h.keys.publicKey);
    const response = await h.save(session, 'EXA_API_KEY', 'sk-test');
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ restart: 'manual' });
    expect(open(h.keys.privateKey, 'EXA_API_KEY', h.records.get('EXA_API_KEY')!)).toBe('sk-test');
    expect(h.log).toHaveBeenCalledWith('secret stored', {
      name: 'EXA_API_KEY',
      created: true,
      by: OWNER,
      replaced: false,
    });
    expect(JSON.stringify(h.log.mock.calls)).not.toContain('sk-test');
  });

  it('refuses other Discord users and failed logins', async () => {
    const stranger = await harness({ userId: '222' });
    expect((await stranger.post('/activity/keys/session', { code: 'code' })).status).toBe(403);
    const failed = await harness({ exchangeOk: false });
    expect((await failed.post('/activity/keys/session', { code: 'code' })).status).toBe(401);
  });

  it('requires the Worker token and a live session', async () => {
    let now = 0;
    const h = await harness({ now: () => now });
    expect((await h.post('/activity/keys/session', { code: 'code' }, { authorization: 'Bearer wrong' })).status).toBe(401);
    expect(h.discordFetch).not.toHaveBeenCalled();
    expect((await h.save('unknown', 'EXA_API_KEY', 'sk-test')).status).toBe(401);
    const { session } = await h.login();
    now = 5 * 60_000;
    expect((await h.save(session, 'EXA_API_KEY', 'sk-test')).status).toBe(401);
    expect(h.records.size).toBe(0);
  });

  it.each(['NODE_OPTIONS', 'HTTP_TOKEN', 'DISCORD_TOKEN', 'DISCO_WALLET_EVM_KEY', 'OPENBAO_TOKEN', 'PATH'])(
    'refuses the name %s',
    async (name) => {
      const h = await harness();
      const { session } = await h.login();
      expect((await h.save(session, name, 'value', { overwrite: true })).status).toBe(403);
      expect(h.records.size).toBe(0);
    },
  );

  it('allows replacements only when requested and calls onStored after successful writes', async () => {
    const onStored = vi.fn(() => 'scheduled' as const);
    const h = await harness({ onStored });
    const { session } = await h.login();
    expect((await h.save(session, 'EXA_API_KEY', 'a\nb')).status).toBe(400);
    const first = await h.save(session, 'EXA_API_KEY', 'first');
    expect(first.status).toBe(201);
    expect((await first.json()).restart).toBe('scheduled');
    expect(onStored).toHaveBeenCalledTimes(1);
    const refused = await h.save(session, 'EXA_API_KEY', 'second');
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'exists' });
    expect(onStored).toHaveBeenCalledTimes(1);
    const second = await h.save(session, 'EXA_API_KEY', 'second', { overwrite: true });
    expect(second.status).toBe(200);
    expect((await second.json()).restart).toBe('scheduled');
    expect(onStored).toHaveBeenCalledTimes(2);
    expect(open(h.keys.privateKey, 'EXA_API_KEY', h.records.get('EXA_API_KEY')!)).toBe('second');
    expect(h.log).toHaveBeenCalledWith('secret stored', {
      name: 'EXA_API_KEY',
      created: false,
      by: OWNER,
      replaced: true,
    });
  });

  it('refuses an environment-only name even when overwrite is requested', async () => {
    vi.stubEnv('EXA_API_KEY', '');
    const onStored = vi.fn(() => 'scheduled' as const);
    const h = await harness({ onStored });
    const { session } = await h.login();
    const response = await h.save(session, 'EXA_API_KEY', 'sk-test', { overwrite: true });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'set in env' });
    expect(h.records.size).toBe(0);
    expect(onStored).not.toHaveBeenCalled();
  });

  it('allows replacing a name loaded from the keystore even though it is in the environment', async () => {
    vi.stubEnv('EXA_API_KEY', 'loaded-value');
    const h = await harness({ storeNames: new Set(['EXA_API_KEY']) });
    const { session } = await h.login();
    expect((await h.save(session, 'EXA_API_KEY', 'first')).status).toBe(201);
    const replacement = await h.save(session, 'EXA_API_KEY', 'second', { overwrite: true });
    expect(replacement.status).toBe(200);
    expect(open(h.keys.privateKey, 'EXA_API_KEY', h.records.get('EXA_API_KEY')!)).toBe('second');
  });

  it('limits logins per client and in total', () => {
    let now = 0;
    const sessions = new KeySessions(() => now);
    for (let i = 0; i < 20; i++) expect(sessions.takeLoginSlot('a')).toBe(true);
    expect(sessions.takeLoginSlot('a')).toBe(false);
    expect(sessions.takeLoginSlot('b')).toBe(true);
    for (let i = 0; i < 179; i++) expect(sessions.takeLoginSlot(`c${i}`)).toBe(true);
    expect(sessions.takeLoginSlot('d')).toBe(false);
    now = 60_000;
    expect(sessions.takeLoginSlot('a')).toBe(true);
  });

  it('validates its config', () => {
    const configured = parseFleet({
      ...base,
      integrations: { keys: { clientId: '42', allowedUsers: [OWNER] } },
    });
    expect(configured.integrations?.keys?.clientId).toBe('42');
    expect(configured.integrations?.keys?.allowedUsers).toEqual([OWNER]);
    expect(() => parseFleet({ ...base, integrations: { keys: { allowedUsers: ['mc'] } } })).toThrow(/keys.allowedUsers/);
    expect(() => parseFleet({ ...base, integrations: { keys: { clientId: 'x' } } })).toThrow(/keys.clientId/);
  });
});

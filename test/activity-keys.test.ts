import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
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

async function harness(
  options: {
    userId?: string;
    exchangeOk?: boolean;
    now?: () => number;
    terminalsAllowedUsers?: string[];
    sandboxed?: boolean;
    runTmux?: (label: string, args: string[]) => Promise<string>;
  } = {},
) {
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
  const sessions = new KeySessions(options.now);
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
      sessions,
      fetchImpl: discordFetch,
      log,
    },
    activityTerminals: {
      token: TOKEN,
      allowedUsers: options.terminalsAllowedUsers ?? [OWNER],
      sessions,
      dataDir: directory,
      sandboxed: options.sandboxed ?? true,
      ...(options.runTmux ? { runTmux: options.runTmux } : {}),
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
  const get = (path: string, headers: Record<string, string> = {}) =>
    realFetch(`${url}${path}`, { headers: { authorization: `Bearer ${TOKEN}`, ...headers } });
  const login = async () => {
    const response = await post('/activity/keys/session', { code: 'code' });
    return (await response.json()) as { session: string; publicKey: typeof keys.publicKey };
  };
  const save = async (session: string, name: string, value: string, extra: object = {}) =>
    post('/activity/keys', { name, record: await browserSeal(keys.publicKey, name, value), ...extra }, { 'x-key-session': session });
  return { keys, records, discordFetch, log, sessions, directory, post, get, login, save };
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
    expect(open(h.keys.privateKey, 'EXA_API_KEY', h.records.get('EXA_API_KEY')!)).toBe('sk-test');
    expect(h.log).toHaveBeenCalledWith('secret stored', { name: 'EXA_API_KEY', created: true, by: OWNER });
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
      expect((await h.save(session, name, 'value')).status).toBe(403);
      expect(h.records.size).toBe(0);
    },
  );

  it('refuses multi-line values and never overwrites', async () => {
    const h = await harness();
    const { session } = await h.login();
    expect((await h.save(session, 'EXA_API_KEY', 'a\nb')).status).toBe(400);
    expect((await h.save(session, 'EXA_API_KEY', 'first')).status).toBe(201);
    const second = await h.save(session, 'EXA_API_KEY', 'second', { overwrite: true });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: 'exists' });
    expect(open(h.keys.privateKey, 'EXA_API_KEY', h.records.get('EXA_API_KEY')!)).toBe('first');
  });

  it('refuses a name that the service environment already sets, even when empty', async () => {
    vi.stubEnv('EXA_API_KEY', '');
    const h = await harness();
    const { session } = await h.login();
    expect((await h.save(session, 'EXA_API_KEY', 'sk-test')).status).toBe(409);
    expect(h.records.size).toBe(0);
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

describe('activity terminals', () => {
  it('requires an Activity session and refuses sessions outside the allowlist', async () => {
    const h = await harness();
    expect((await h.get('/activity/terminals?channel=123')).status).toBe(401);
    expect(
      (
        await h.get('/activity/terminals?channel=123', {
          authorization: 'Bearer wrong',
          'x-key-session': h.sessions.open(OWNER),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await h.get('/activity/terminals?channel=123', {
          'x-key-session': h.sessions.open('222'),
        })
      ).status,
    ).toBe(403);
  });

  it('returns 404 when no terminal users are allowlisted and refuses traversal channels', async () => {
    const disabled = await harness({ terminalsAllowedUsers: [] });
    expect((await disabled.get('/activity/terminals?channel=123')).status).toBe(404);

    const h = await harness();
    const { session } = await h.login();
    const response = await h.get('/activity/terminals?channel=..%2F..', { 'x-key-session': session });
    expect(response.status).toBe(400);
  });

  it('returns channel snapshots with filename validation', async () => {
    const h = await harness();
    const { session } = await h.login();
    const label = '0123456789ab';
    const directory = join(h.directory, 'terminals', '123', label);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'main.txt'), 'agent output');
    writeFileSync(join(directory, 'bad name.txt'), 'must not be returned');
    const response = await h.get('/activity/terminals?channel=123', { 'x-key-session': session });
    expect(response.status).toBe(200);
    const result = (await response.json()) as {
      sessions: { id: string; name: string; text: string; updatedAt: string }[];
    };
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({ id: `${label}/main`, name: 'main', text: 'agent output' });
    expect(Number.isNaN(Date.parse(result.sessions[0]!.updatedAt))).toBe(false);
  });

  it('caps responses to 16 sessions and 64 KB per snapshot', async () => {
    const h = await harness();
    const { session } = await h.login();
    for (let index = 0; index < 20; index++) {
      const label = index < 10 ? '000000000001' : '000000000002';
      const directory = join(h.directory, 'terminals', '123', label);
      mkdirSync(directory, { recursive: true });
      const path = join(directory, `session-${index}.txt`);
      writeFileSync(path, 'x'.repeat(70_000));
      const time = new Date(1_700_000_000_000 + index * 1000);
      utimesSync(path, time, time);
    }
    const response = await h.get('/activity/terminals?channel=123', { 'x-key-session': session });
    const result = (await response.json()) as { sessions: { text: string }[] };
    expect(result.sessions).toHaveLength(16);
    expect(result.sessions.every((item) => new TextEncoder().encode(item.text).byteLength <= 64 * 1024)).toBe(true);
  });

  it('does not serve symlinked snapshots or label directories', async () => {
    const h = await harness();
    const { session } = await h.login();
    const channelDirectory = join(h.directory, 'terminals', '123');
    const labelDirectory = join(channelDirectory, '0123456789ab');
    const outsideDirectory = join(h.directory, 'outside');
    mkdirSync(labelDirectory, { recursive: true });
    mkdirSync(outsideDirectory);
    writeFileSync(join(labelDirectory, 'main.txt'), 'safe snapshot');
    writeFileSync(join(h.directory, 'outside.txt'), 'must not be served');
    writeFileSync(join(outsideDirectory, 'escaped.txt'), 'must not be served');
    symlinkSync(join(h.directory, 'outside.txt'), join(labelDirectory, 'linked.txt'));
    symlinkSync(outsideDirectory, join(channelDirectory, 'abcdef012345'));

    const response = await h.get('/activity/terminals?channel=123', { 'x-key-session': session });
    const result = (await response.json()) as { sessions: { id: string; text: string }[] };
    expect(result.sessions).toEqual([
      { id: '0123456789ab/main', name: 'main', text: 'safe snapshot', updatedAt: expect.any(String) },
    ]);
  });

  it('captures host sessions live and removes stale snapshot data', async () => {
    const calls: { label: string; args: string[] }[] = [];
    const liveLabel = 'aaaaaaaaaaaa';
    const goneLabel = 'bbbbbbbbbbbb';
    const h = await harness({
      sandboxed: false,
      runTmux: async (label, args) => {
        calls.push({ label, args });
        if (label === goneLabel) throw new Error('no server running on the test socket');
        if (args[0] === 'list-sessions') return 'main\n';
        if (args[0] === 'capture-pane') return 'live output';
        throw new Error('unexpected tmux command');
      },
    });
    const { session } = await h.login();
    const liveDirectory = join(h.directory, 'terminals', '123', liveLabel);
    const goneDirectory = join(h.directory, 'terminals', '123', goneLabel);
    mkdirSync(liveDirectory, { recursive: true });
    mkdirSync(goneDirectory, { recursive: true });
    const staleSnapshot = join(liveDirectory, 'gone.txt');
    writeFileSync(staleSnapshot, 'stale');
    writeFileSync(join(goneDirectory, 'main.txt'), 'stale server data');

    const response = await h.get('/activity/terminals?channel=123', { 'x-key-session': session });
    const result = (await response.json()) as {
      sessions: { id: string; name: string; text: string; updatedAt: string }[];
    };
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      id: `${liveLabel}/main`,
      name: 'main',
      text: 'live output',
    });
    expect(Number.isNaN(Date.parse(result.sessions[0]!.updatedAt))).toBe(false);
    expect(existsSync(staleSnapshot)).toBe(false);
    expect(existsSync(goneDirectory)).toBe(false);
    expect(calls).toEqual([
      { label: liveLabel, args: ['list-sessions', '-F', '#{session_name}'] },
      { label: liveLabel, args: ['capture-pane', '-p', '-J', '-t', '=main:', '-S', '-200'] },
      { label: goneLabel, args: ['list-sessions', '-F', '#{session_name}'] },
    ]);
  });
});

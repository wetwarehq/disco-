import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageFlags, type ChatInputCommandInteraction } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotClient } from '../src/discord/gateway.js';
import { parseFleet } from '../src/fleet/config.js';
import { WalletService, type WalletClient, type WalletSession } from '../src/tools/wallet/index.js';

const USER = '100000000000000001';
const ADDRESS = `0x${'aB'.repeat(20)}`;

function session(topic: string, over: Partial<WalletSession> = {}): WalletSession {
  return {
    topic,
    expiry: Math.floor(Date.now() / 1000) + 3600,
    namespaces: { eip155: { accounts: [`eip155:8453:${ADDRESS}`] } },
    peer: { metadata: { name: 'Rainbow' } },
    ...over,
  };
}

function fakeClient(initial: WalletSession[] = []) {
  const sessions = new Map(initial.map((entry) => [entry.topic, entry]));
  const approvals: { approve: (s: WalletSession) => void; reject: (e: Error) => void }[] = [];
  const listeners = new Map<string, (event: { topic: string }) => void>();
  const client = {
    connect: vi.fn(async () => ({
      uri: 'wc:test@2?symKey=secret',
      approval: () =>
        new Promise<WalletSession>((resolve, reject) => {
          approvals.push({
            approve: (s) => {
              sessions.set(s.topic, s);
              resolve(s);
            },
            reject,
          });
        }),
    })),
    disconnect: vi.fn(async ({ topic }: { topic: string }) => {
      sessions.delete(topic);
    }),
    session: { getAll: () => [...sessions.values()] },
    on: vi.fn((event: string, listener: (event: { topic: string }) => void) => listeners.set(event, listener)),
  };
  return { client: client as typeof client & WalletClient, approvals, listeners, sessions };
}

let dir: string;
let dbPath: string;
let service: WalletService;

function start(client: WalletClient, over: { allowedUsers?: string[]; pairingTtlMs?: number } = {}): WalletService {
  service = new WalletService({
    dbPath,
    allowedUsers: [USER],
    createClient: async () => client,
    relayTimeoutMs: 50,
    ...over,
  });
  return service;
}

beforeEach(() => {
  service = undefined as unknown as WalletService;
  dir = mkdtempSync(join(tmpdir(), 'wallet-'));
  dbPath = join(dir, 'wallet.db');
});
afterEach(() => {
  service?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('WalletService', () => {
  it('refuses to pair unless the user is listed', async () => {
    const { client } = fakeClient();
    await expect(start(client, { allowedUsers: [] }).connect(USER)).rejects.toThrow('allowedUsers');
    service.close();
    await expect(start(client, { allowedUsers: ['2'] }).connect(USER)).rejects.toThrow('not authorized');
    expect(client.connect).not.toHaveBeenCalled();
  });

  it('links, survives a restart, and unlinks', async () => {
    const fake = fakeClient();
    const pairing = await start(fake.client).connect(USER);
    expect(fake.client.connect).toHaveBeenCalledWith({
      optionalNamespaces: { eip155: expect.objectContaining({ chains: ['eip155:8453'], methods: ['personal_sign'] }) },
    });
    fake.approvals[0]!.approve(session('t1'));
    await expect(pairing.linked).resolves.toMatchObject({ address: ADDRESS, walletName: 'Rainbow' });
    await expect(service.connect(USER)).rejects.toThrow('already linked');

    service.close();
    start(fake.client);
    await expect(service.status(USER)).resolves.toMatchObject({ address: ADDRESS });
    await expect(service.status('2')).resolves.toBeNull();
    await expect(service.disconnect(USER)).resolves.toEqual({ removed: true, notified: true });
    expect(fake.sessions.size).toBe(0);
    await expect(service.status(USER)).resolves.toBeNull();
  });

  it('keeps only the newest pairing', async () => {
    const fake = fakeClient();
    const first = await start(fake.client).connect(USER);
    const second = await service.connect(USER);
    fake.approvals[0]!.approve(session('old'));
    await expect(first.linked).rejects.toThrow('replaced');
    fake.approvals[1]!.approve(session('new'));
    await second.linked;
    expect([...fake.sessions.keys()]).toEqual(['new']);
    expect(service.store.link(USER)?.topic).toBe('new');
  });

  it('cancels a pending pairing on disconnect', async () => {
    const fake = fakeClient();
    const pairing = await start(fake.client).connect(USER);
    await expect(service.disconnect(USER)).resolves.toEqual({ removed: true, notified: true });
    fake.approvals[0]!.approve(session('late'));
    await expect(pairing.linked).rejects.toThrow('cancelled');
    expect(fake.sessions.size).toBe(0);
  });

  it('ends a session approved after the pairing expired', async () => {
    const fake = fakeClient();
    const pairing = await start(fake.client, { pairingTtlMs: 10 }).connect(USER);
    await expect(pairing.linked).rejects.toThrow('expired');
    fake.approvals[0]!.approve(session('late'));
    await vi.waitFor(() => expect(fake.sessions.size).toBe(0));
    expect(service.store.links()).toEqual([]);
  });

  it('rejects a declined pairing and a wallet without a Base account', async () => {
    const fake = fakeClient();
    const declined = await start(fake.client).connect(USER);
    fake.approvals[0]!.reject(new Error('wc:test@2?symKey=secret'));
    await expect(declined.linked).rejects.toThrow('The pairing was declined or expired.');
    const wrongChain = await service.connect(USER);
    fake.approvals[1]!.approve(session('eth', { namespaces: { eip155: { accounts: [`eip155:1:${ADDRESS}`] } } }));
    await expect(wrongChain.linked).rejects.toThrow('Base');
    expect(fake.sessions.size).toBe(0);
  });

  it('forgets a link when the wallet disconnects or the session expires', async () => {
    const fake = fakeClient([session('t1')]);
    start(fake.client).store.saveLink(USER, 't1');
    await service.restore();
    fake.listeners.get('session_delete')!({ topic: 't1' });
    expect(service.store.link(USER)).toBeNull();
    fake.sessions.set('t2', session('t2', { expiry: 1 }));
    service.store.saveLink(USER, 't2');
    await expect(service.status(USER)).resolves.toBeNull();
    expect(service.store.link(USER)).toBeNull();
  });

  it('unlinks locally when the relay is unreachable, then ends the session on the next start', async () => {
    const fake = fakeClient([session('t1')]);
    start(fake.client).store.saveLink(USER, 't1');
    fake.client.disconnect.mockImplementationOnce(() => new Promise(() => {}));
    await expect(service.disconnect(USER)).resolves.toEqual({ removed: true, notified: false });
    service.close();
    await start(fake.client).disconnect(USER);
    await service.connect(USER);
    expect(fake.sessions.size).toBe(0);
  });

  it('retries after the client fails to start', async () => {
    const fake = fakeClient();
    let attempts = 0;
    service = new WalletService({
      dbPath,
      allowedUsers: [USER],
      createClient: async () => {
        if (attempts++ === 0) throw new Error('offline');
        return fake.client;
      },
    });
    await expect(service.connect(USER)).rejects.toThrow('offline');
    await expect(service.connect(USER)).resolves.toHaveProperty('uri');
  });
});

describe('WalletStore', () => {
  it('stores WalletConnect state in owner-only files', async () => {
    const { store } = start(fakeClient().client);
    await store.setItem('a', { n: 1 });
    await store.setItem('b', [2]);
    await store.setItem('a', undefined);
    expect(await store.getItem('a')).toBeUndefined();
    expect(await store.getEntries()).toEqual([['b', [2]]]);
    for (const suffix of ['', '-wal', '-shm']) expect(statSync(dbPath + suffix).mode & 0o777).toBe(0o600);
  });
});

describe('integrations.wallet', () => {
  const bots = [{ name: 'disco', tokenEnv: 'TOKEN' }];
  it('validates allowedUsers', () => {
    start(fakeClient().client);
    expect(parseFleet({ bots, integrations: { wallet: { allowedUsers: [USER] } } }).integrations?.wallet).toEqual({
      allowedUsers: [USER],
    });
    expect(() => parseFleet({ bots, integrations: { wallet: { allowedUsers: ['mc'] } } })).toThrow('allowedUsers');
    expect(() => parseFleet({ bots, integrations: { wallet: [] } })).toThrow('must be an object');
  });
});

describe('integrations.host', () => {
  const bots = [{ name: 'disco', tokenEnv: 'TOKEN' }];

  it('validates allowedUsers and defaults the socket path', () => {
    expect(parseFleet({ bots, integrations: { host: { allowedUsers: [USER] } } }).integrations?.host).toEqual({
      allowedUsers: [USER],
      socket: '/run/disco-host/host.sock',
      passkey: { origin: 'https://apps.getwetware.xyz', rpId: 'apps.getwetware.xyz' },
    });
    expect(
      parseFleet({ bots, integrations: { host: { allowedUsers: [USER], socket: ' /tmp/host.sock ' } } }).integrations
        ?.host,
    ).toEqual({
      allowedUsers: [USER],
      socket: '/tmp/host.sock',
      passkey: { origin: 'https://apps.getwetware.xyz', rpId: 'apps.getwetware.xyz' },
    });
    expect(
      parseFleet({
        bots,
        integrations: { host: { allowedUsers: [USER], passkey: { origin: 'https://term.getwetware.xyz', rpId: 'getwetware.xyz' } } },
      }).integrations?.host?.passkey,
    ).toEqual({ origin: 'https://term.getwetware.xyz', rpId: 'getwetware.xyz' });
    expect(() => parseFleet({ bots, integrations: { host: { allowedUsers: ['mc'] } } })).toThrow('allowedUsers');
    expect(() => parseFleet({ bots, integrations: { host: {} } })).toThrow('allowedUsers');
    expect(() => parseFleet({ bots, integrations: { host: { allowedUsers: [USER], socket: ' ' } } })).toThrow('socket');
    expect(() => parseFleet({ bots, integrations: { host: { allowedUsers: [USER], passkey: [] } } })).toThrow('passkey');
    expect(
      () => parseFleet({ bots, integrations: { host: { allowedUsers: [USER], passkey: { origin: 'http://apps.getwetware.xyz' } } } }),
    ).toThrow('HTTPS origin');
    expect(
      () => parseFleet({ bots, integrations: { host: { allowedUsers: [USER], passkey: { origin: 'https://apps.getwetware.xyz/path' } } } }),
    ).toThrow('HTTPS origin');
    expect(
      () => parseFleet({ bots, integrations: { host: { allowedUsers: [USER], passkey: { rpId: 'other.example' } } } }),
    ).toThrow('rpId');
    expect(() => parseFleet({ bots, integrations: { host: [] } })).toThrow('must be an object');
  });
});

describe('/wallet', () => {
  const run = async (sub: string, guildId: string | null = '1', uploadError?: Error) => {
    const bot = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    (bot as unknown as { wallet: WalletService }).wallet = service;
    const deferReply = vi.fn(async () => {});
    const editReply = vi.fn(async (payload: { content: string; files: { name: string }[]; attachments: [] }) => {
      if (uploadError && payload.files.length > 0) throw uploadError;
    });
    const interaction = { user: { id: USER }, guildId, options: { getSubcommand: () => sub }, deferReply, editReply };
    const done = (
      bot as unknown as { handleWalletCommand(i: ChatInputCommandInteraction): Promise<void> }
    ).handleWalletCommand(interaction as unknown as ChatInputCommandInteraction);
    return { done, deferReply, editReply };
  };

  it('shows the QR privately, then replaces it with the linked address', async () => {
    const fake = fakeClient();
    start(fake.client);
    const { done, deferReply, editReply } = await run('connect');
    await vi.waitFor(() => expect(editReply).toHaveBeenCalledTimes(1));
    expect(deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(editReply.mock.calls[0]![0]).toMatchObject({ files: [{ name: 'walletconnect.png' }] });
    fake.approvals[0]!.approve(session('t1'));
    await done;
    const last = editReply.mock.calls.at(-1)![0];
    expect(last).toMatchObject({ files: [], attachments: [] });
    expect(last.content).toContain(ADDRESS);
    expect(last.content).not.toContain('symKey');
  });

  it('sends the link as text when Discord rejects the QR upload', async () => {
    const fake = fakeClient();
    start(fake.client);
    const { done, editReply } = await run('connect', '1', new Error('Missing Permissions'));
    await vi.waitFor(() => expect(editReply).toHaveBeenCalledTimes(2));
    expect(editReply.mock.calls[1]![0]).toMatchObject({ files: [], content: expect.stringContaining('wc:test@2') });
    fake.approvals[0]!.approve(session('t1'));
    await done;
    expect(editReply.mock.calls.at(-1)![0].content).toContain(ADDRESS);
  });

  it('refuses to pair in a DM', async () => {
    const fake = fakeClient();
    start(fake.client);
    const { done, editReply } = await run('connect', null);
    await done;
    expect(editReply.mock.calls[0]![0].content).toContain('server channel');
    expect(fake.client.connect).not.toHaveBeenCalled();
  });
});

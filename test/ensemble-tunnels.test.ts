import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { handle, type Env, type R2Like } from '../apps/worker/src/handler.js';
import { EnsembleManager } from '../src/ensemble/rooms.js';
import {
  BoreTunnelManager,
  SshxSessionManager,
  parseBoreListening,
  parseSshxUrl,
  rewriteSshxProxyUrl,
  type SpawnFn,
  type SpawnedProcess,
} from '../src/ensemble/tunnels.js';

function fakeSpawn(emitLine: string): { spawn: SpawnFn; killed: string[]; calls: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> } {
  const killed: string[] = [];
  const calls: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
  const spawn: SpawnFn = (cmd, args, opts) => {
    calls.push({ cmd, args, env: opts.env });
    const proc = new EventEmitter() as SpawnedProcess;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = (sig) => {
      killed.push(String(sig ?? 'SIGTERM'));
      return true;
    };
    queueMicrotask(() => {
      proc.stdout?.emit('data', Buffer.from(emitLine));
    });
    return proc;
  };
  return { spawn, killed, calls };
}

describe('bore & sshx ensemble managers', () => {
  it('parses bore listening output and passes BORE_SECRET via env', async () => {
    expect(parseBoreListening('2026-12-27 INFO bore_cli::client: listening at disco.getwetware.xyz:20042\n')).toEqual({
      host: 'disco.getwetware.xyz',
      port: 20042,
    });
    const fake = fakeSpawn('listening at disco.getwetware.xyz:20042\n');
    const tunnels = new BoreTunnelManager({
      server: 'disco.getwetware.xyz',
      secret: 'sealed-bore-secret',
      spawn: fake.spawn,
    });
    const tunnel = await tunnels.open('ens-t1', 5173);
    expect(tunnel).toEqual({
      roomId: 'ens-t1',
      localPort: 5173,
      remoteHost: 'disco.getwetware.xyz',
      remotePort: 20042,
      url: 'http://disco.getwetware.xyz:20042',
    });
    expect(fake.calls[0]?.args).toEqual(['local', '5173', '--to', 'disco.getwetware.xyz']);
    expect(fake.calls[0]?.env?.BORE_SECRET).toBe('sealed-bore-secret');
    expect(tunnels.close('ens-t1')).toBe(true);
    expect(fake.killed).toEqual(['SIGTERM']);
  });

  it('parses sshx URL (stripping ANSI color codes) and rewrites only when self-hosted proxy is enabled', async () => {
    const raw = 'https://sshx.io/s/AbCd1234#secretKey';
    expect(parseSshxUrl(`  ➜  Link: \x1b[1;36m${raw}\x1b[0m\n`)).toBe(raw);
    expect(rewriteSshxProxyUrl(raw, 'https://apps.getwetware.xyz')).toBe(
      'https://apps.getwetware.xyz/ensemble/sshx/s/AbCd1234#secretKey',
    );

    const fake = fakeSpawn(`  ➜  Link: \x1b[1;36m${raw}\x1b[0m\n`);
    const sshx = new SshxSessionManager({
      server: 'https://disco.getwetware.xyz/ensemble/sshx',
      publicBaseUrl: 'https://apps.getwetware.xyz',
      proxyViaApps: true,
      spawn: fake.spawn,
    });
    const session = await sshx.open('ens-t1');
    expect(session.rawUrl).toBe(raw);
    expect(session.url).toBe('https://apps.getwetware.xyz/ensemble/sshx/s/AbCd1234#secretKey');
    expect(sshx.close('ens-t1')).toBe(true);

    const hostedFake = fakeSpawn(`  ➜  Link: ${raw}\n`);
    const hostedSshx = new SshxSessionManager({
      publicBaseUrl: 'https://apps.getwetware.xyz',
      proxyViaApps: false,
      spawn: hostedFake.spawn,
    });
    const hostedSession = await hostedSshx.open('ens-t2');
    expect(hostedSession.url).toBe(raw);
    hostedSshx.close('ens-t2');
  });

  it('persists tunnel and terminal fields on EnsembleManager and cleans up on close', async () => {
    const boreFake = fakeSpawn('listening at disco.getwetware.xyz:20100\n');
    const sshxFake = fakeSpawn('Link: https://sshx.io/s/xyz99#key1\n');
    const manager = new EnsembleManager({
      dbPath: ':memory:',
      publicBaseUrl: 'https://apps.getwetware.xyz',
      tunnels: new BoreTunnelManager({ server: 'disco.getwetware.xyz', spawn: boreFake.spawn }),
      sshx: new SshxSessionManager({ publicBaseUrl: 'https://apps.getwetware.xyz', spawn: sshxFake.spawn }),
    });
    manager.create({ channelId: '100', createdBy: 'mc', roomId: 'ens-live1' });

    const { room: r1 } = await manager.openTunnel('ens-live1', 3000);
    expect(r1.borePort).toBe(20100);
    expect(r1.boreUrl).toBe('http://disco.getwetware.xyz:20100');

    const { room: r2 } = await manager.openTerminal('ens-live1');
    expect(r2.sshxUrl).toBe('https://apps.getwetware.xyz/ensemble/sshx/s/xyz99#key1');

    manager.close('ens-live1');
    expect(boreFake.killed).toEqual(['SIGTERM']);
    expect(sshxFake.killed).toEqual(['SIGTERM']);
    manager.closeDb();
  });
});

describe('Activity Worker ensemble WebSocket & HTTP proxy', () => {
  const emptyBucket: R2Like = {
    get: async () => null,
    head: async () => null,
    put: async () => undefined,
  };

  it('proxies /ensemble/pad/* and /ensemble/sshx/* preserving WebSocket upgrade headers', async () => {
    const upstreamFetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('ok', { status: 200 }));
    const env: Env = {
      BUCKET: emptyBucket,
      PUBLISH_TOKEN: 'tok',
      DISCORD_CLIENT_ID: '123',
      DISCO_URL: 'https://disco.getwetware.xyz',
      ENSEMBLE_UPSTREAM_URL: 'https://disco.getwetware.xyz',
      UPSTREAM_FETCH: upstreamFetch as unknown as typeof fetch,
    };

    const wsReq = new Request('https://apps.getwetware.xyz/ensemble/pad/api/socket/ens-abc?v=1', {
      headers: {
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'sec-websocket-version': '13',
      },
    });
    const res = await handle(wsReq, env);
    expect(res.status).toBe(200);
    expect(upstreamFetch).toHaveBeenCalledOnce();
    const [targetUrl, init] = upstreamFetch.mock.calls[0]!;
    expect(targetUrl).toBe('https://disco.getwetware.xyz/ensemble/pad/api/socket/ens-abc?v=1');
    const forwarded = new Headers(init?.headers);
    expect(forwarded.get('upgrade')).toBe('websocket');
    expect(forwarded.get('x-forwarded-host')).toBe('apps.getwetware.xyz');
  });

  it('returns 503 when ENSEMBLE_UPSTREAM_URL is not configured', async () => {
    const env: Env = {
      BUCKET: emptyBucket,
      PUBLISH_TOKEN: 'tok',
      DISCORD_CLIENT_ID: '123',
      DISCO_URL: 'https://disco.getwetware.xyz',
    };
    const res = await handle(new Request('https://apps.getwetware.xyz/ensemble/sshx/s/abc'), env);
    expect(res.status).toBe(503);
  });
});

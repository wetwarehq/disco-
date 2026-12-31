import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadRuntime } from '../src/fleet/config.js';
import { handleSetupRequest, issueCode, SETUP_KEYS } from '../src/http/setup.js';
import { runWalletKeyAsync } from '../src/wallet-key.js';
import { runCliAsync } from '../src/keystore/cli.js';
import {
  initOpenBaoStore,
  listOpenBaoSecrets,
  openBaoConfigFromEnv,
  openOpenBaoStore,
  sealIntoOpenBao,
  waitForOpenBaoReady,
  type OpenBaoConfig,
} from '../src/keystore/openbao.js';
import { generateKeys, KEM, MASTER_KEM } from '../src/keystore/seal.js';
import { applyKeystore, createEmptyStore, sealInto } from '../src/keystore/store.js';
import { runLedgerKeyAsync } from '../src/ledger-key.js';

const directories: string[] = [];
const servers: Server[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'disco-openbao-'));
  directories.push(dir);
  return dir;
}

interface MockBao {
  addr: string;
  token: string;
  roleId: string;
  secretId: string;
  records: Map<string, { version: number; data: unknown }>;
  healthStatus: number;
  healthCalls: number;
  onHealth?: (call: number) => number;
  rawWrites: string[];
  close: () => Promise<void>;
}

async function startMockBao(mount = 'secret', prefix = 'disco'): Promise<MockBao> {
  const token = 'hvs.test-openbao-token';
  const roleId = 'role-disco-1';
  const secretId = 'secret-disco-1';
  const records = new Map<string, { version: number; data: unknown }>();
  const rawWrites: string[] = [];
  const state: MockBao = {
    addr: '',
    token,
    roleId,
    secretId,
    records,
    healthStatus: 200,
    healthCalls: 0,
    rawWrites,
    close: async () => {},
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      if (url.pathname === '/v1/sys/health') {
        state.healthCalls += 1;
        const code = state.onHealth ? state.onHealth(state.healthCalls) : state.healthStatus;
        send(code, { initialized: code !== 501, sealed: code === 503 });
        return;
      }

      if (url.pathname === '/v1/auth/approle/login' && req.method === 'POST') {
        const parsed = JSON.parse(bodyText) as { role_id?: string; secret_id?: string };
        if (parsed.role_id === roleId && parsed.secret_id === secretId) {
          send(200, { auth: { client_token: token } });
        } else {
          send(400, { errors: ['invalid role or secret ID'] });
        }
        return;
      }

      if (req.headers['x-vault-token'] !== token) {
        send(403, { errors: ['permission denied'] });
        return;
      }

      const dataPrefix = `/v1/${mount}/data/${prefix}/`;
      const metaPrefix = `/v1/${mount}/metadata/${prefix}/`;
      const metaListPath = `/v1/${mount}/metadata/${prefix}`;

      if (url.pathname === metaListPath && (req.method === 'LIST' || url.searchParams.get('list') === 'true')) {
        if (records.size === 0) {
          send(404, { errors: [] });
          return;
        }
        send(200, { data: { keys: [...records.keys()] } });
        return;
      }

      if (url.pathname.startsWith(metaPrefix) && req.method === 'DELETE') {
        const key = url.pathname.slice(metaPrefix.length);
        records.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }

      if (url.pathname.startsWith(dataPrefix)) {
        const key = url.pathname.slice(dataPrefix.length);
        if (req.method === 'GET') {
          const entry = records.get(key);
          if (!entry) {
            send(404, { errors: [] });
            return;
          }
          send(200, { data: { data: entry.data, metadata: { version: entry.version } } });
          return;
        }
        if (req.method === 'POST') {
          rawWrites.push(bodyText);
          const parsed = JSON.parse(bodyText) as { options?: { cas?: number }; data?: unknown };
          const current = records.get(key);
          const currentVersion = current?.version ?? 0;
          if (parsed.options?.cas !== undefined && parsed.options.cas !== currentVersion) {
            send(400, { errors: ['check-and-set parameter did not match the current version'] });
            return;
          }
          const nextVersion = currentVersion + 1;
          records.set(key, { version: nextVersion, data: parsed.data });
          send(200, { data: { version: nextVersion } });
          return;
        }
      }

      send(404, { errors: ['not found'] });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  state.addr = `http://127.0.0.1:${port}`;
  state.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return state;
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('OpenBao + P==BQP lattice keystore', () => {
  it('seals secrets client-side with X25519MLKEM1024 so OpenBao never sees plaintext', async () => {
    const bao = await startMockBao();
    const keys = generateKeys(MASTER_KEM);
    const config: OpenBaoConfig = { addr: bao.addr, mount: 'secret', path: 'disco', token: bao.token };

    await initOpenBaoStore(config, keys.publicKey);
    await expect(initOpenBaoStore(config, keys.publicKey)).rejects.toThrow(/refusing to overwrite/);

    const secretValue = 'sk-or-v1-super-secret-lattice-token';
    await sealIntoOpenBao(config, { OPENROUTER_API_KEY: secretValue, DISCORD_TOKEN_DISCO: 'discord-tok' });

    expect(bao.rawWrites.join('\n')).not.toContain(secretValue);
    expect(bao.rawWrites.join('\n')).not.toContain('discord-tok');
    expect(await listOpenBaoSecrets(config)).toEqual(['DISCORD_TOKEN_DISCO', 'OPENROUTER_API_KEY']);

    const opened = await openOpenBaoStore(config, keys.privateKey);
    expect(opened).toEqual({
      OPENROUTER_API_KEY: secretValue,
      DISCORD_TOKEN_DISCO: 'discord-tok',
    });

    const wrongKeys = generateKeys(MASTER_KEM);
    await expect(openOpenBaoStore(config, wrongKeys.privateKey)).rejects.toThrow(/does not match/);
  });

  it('loads OpenBao secrets in applyKeystore, retries until unsealed, and fails closed when sealed or keyless', async () => {
    const bao = await startMockBao();
    const dir = tempDir();
    const keyPath = join(dir, 'disco.keystore.key');
    const tokenPath = join(dir, 'openbao.token');
    const keys = generateKeys(MASTER_KEM);
    writeFileSync(keyPath, keys.privateKey, { mode: 0o400 });
    writeFileSync(tokenPath, `${bao.token}\n`, { mode: 0o400 });

    const config: OpenBaoConfig = { addr: bao.addr, mount: 'secret', path: 'disco', token: bao.token };
    await initOpenBaoStore(config, keys.publicKey);
    await sealIntoOpenBao(config, {
      OPENROUTER_API_KEY: 'bao-openrouter',
      HOOK_TOKEN: 'bao-hook',
    });

    // Simulate OpenBao unsealing on the 3rd health poll
    bao.onHealth = (call) => (call < 3 ? 503 : 200);
    const env: NodeJS.ProcessEnv = {
      CREDENTIALS_DIRECTORY: dir,
      OPENBAO_ADDR: bao.addr,
      OPENROUTER_API_KEY: 'plaintext-override',
    };
    const logs: string[] = [];
    const result = await applyKeystore(env, (line) => logs.push(line), {
      openbao: { ...openBaoConfigFromEnv(env)!, pollIntervalMs: 10, healthTimeoutMs: 1000 },
    });

    expect(result.loaded).toEqual(['HOOK_TOKEN']);
    expect(bao.healthCalls).toBe(3);
    expect(env.OPENROUTER_API_KEY).toBe('plaintext-override');
    expect(env.HOOK_TOKEN).toBe('bao-hook');
    expect(JSON.parse(logs[0]!)).toEqual({
      msg: 'keystore loaded',
      backend: 'openbao',
      names: ['HOOK_TOKEN', 'OPENROUTER_API_KEY'],
      shadowed: ['OPENROUTER_API_KEY'],
    });
    expect(logs.join('\n')).not.toContain('bao-hook');

    // Fail closed when sealed beyond timeout
    bao.onHealth = undefined;
    bao.healthStatus = 503;
    await expect(
      applyKeystore(
        { KEYSTORE_KEY_FILE: keyPath, OPENBAO_ADDR: bao.addr, OPENBAO_TOKEN: bao.token },
        () => {},
        { openbao: { addr: bao.addr, mount: 'secret', path: 'disco', token: bao.token, pollIntervalMs: 10, healthTimeoutMs: 30 } },
      ),
    ).rejects.toThrow(/sealed \(HTTP 503\)/);

    // Fail closed when private key is missing
    bao.healthStatus = 200;
    await expect(
      applyKeystore({ OPENBAO_ADDR: bao.addr, OPENBAO_TOKEN: bao.token }, () => {}),
    ).rejects.toThrow(/no private key is available/);
  });

  it('supports AppRole auth and Runtime config parsing', async () => {
    const bao = await startMockBao();
    const dir = tempDir();
    const secretIdPath = join(dir, 'openbao.secret_id');
    writeFileSync(secretIdPath, `${bao.secretId}\n`, { mode: 0o400 });

    const env: NodeJS.ProcessEnv = {
      OPENBAO_ADDR: `${bao.addr}/`,
      OPENBAO_MOUNT: 'secret',
      OPENBAO_PATH: 'disco',
      OPENBAO_ROLE_ID: bao.roleId,
      CREDENTIALS_DIRECTORY: dir,
    };
    const rt = loadRuntime(env);
    expect(rt.openbao?.addr).toBe(bao.addr);
    expect(rt.openbao?.roleId).toBe(bao.roleId);
    expect(rt.openbao?.secretIdFile).toBe(secretIdPath);
    expect(loadRuntime({}).openbao).toBeUndefined();

    const keys = generateKeys(MASTER_KEM);
    await initOpenBaoStore(rt.openbao!, keys.publicKey);
    await sealIntoOpenBao(rt.openbao!, { LINEAR_API_KEY: 'lin-approle-secret' });
    expect(await openOpenBaoStore(rt.openbao!, keys.privateKey)).toEqual({
      LINEAR_API_KEY: 'lin-approle-secret',
    });
  });

  it('migrates legacy X25519MLKEM768 keystore.sealed to OpenBao X25519MLKEM1024 via CLI', async () => {
    const bao = await startMockBao();
    const dir = tempDir();
    const legacyStore = join(dir, 'keystore.sealed');
    const legacyKey = join(dir, 'legacy.key');
    const newKey = join(dir, 'openbao.key');

    const legacy = generateKeys(KEM);
    writeFileSync(legacyKey, legacy.privateKey, { mode: 0o400 });
    createEmptyStore(legacyStore, legacy.publicKey);
    sealInto(legacyStore, {
      GITHUB_TOKEN: 'ghp-migrated',
      OPENROUTER_API_KEY: 'or-migrated',
    });

    const out: string[] = [];
    const env: NodeJS.ProcessEnv = {
      OPENBAO_ADDR: bao.addr,
      OPENBAO_TOKEN: bao.token,
    };
    await runCliAsync(['migrate', '--store', legacyStore, '--key', legacyKey, '--new-key', newKey], {
      env,
      stdout: (line) => out.push(line),
    });
    expect(out.join('\n')).toBe('GITHUB_TOKEN\nOPENROUTER_API_KEY');

    const opened = await openOpenBaoStore(
      { addr: bao.addr, mount: 'secret', path: 'disco', token: bao.token },
      readFileSync(newKey, 'utf8'),
    );
    expect(opened).toEqual({
      GITHUB_TOKEN: 'ghp-migrated',
      OPENROUTER_API_KEY: 'or-migrated',
    });

    // CLI set, list, check against OpenBao
    const cliOut: string[] = [];
    await runCliAsync(['set', 'HOOK_TOKEN'], {
      env,
      readStdin: () => 'hook-from-stdin\n',
      stdout: (line) => cliOut.push(line),
    });
    await runCliAsync(['list'], { env, stdout: (line) => cliOut.push(line) });
    await runCliAsync(['check', '--key', newKey], { env, stdout: (line) => cliOut.push(line) });
    expect(cliOut).toContain('HOOK_TOKEN');
    expect(cliOut.at(-1)).toBe('GITHUB_TOKEN\nHOOK_TOKEN\nOPENROUTER_API_KEY\nok');
  });

  it('writes /setup submissions, wallet-key, and ledger-key directly into OpenBao when configured', async () => {
    const bao = await startMockBao();
    const dir = tempDir();
    const keys = generateKeys(MASTER_KEM);
    const config: OpenBaoConfig = { addr: bao.addr, mount: 'secret', path: 'disco', token: bao.token };
    await initOpenBaoStore(config, keys.publicKey);

    // Test /setup write-through
    const codeFile = join(dir, 'setup-code');
    const secretsFile = join(dir, 'secrets.env');
    const code = issueCode(codeFile, 60_000, 1000);
    const server = createServer((req, res) => {
      void handleSetupRequest(req, res, {
        codeFile,
        secretsFile,
        openbao: config,
        allowed: SETUP_KEYS,
        now: () => 2000,
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    servers.push(server);
    const { port } = server.address() as AddressInfo;

    const response = await fetch(`http://127.0.0.1:${port}/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, GITHUB_TOKEN: 'ghp-via-setup' }).toString(),
    });
    expect(response.status).toBe(200);

    // Test wallet-key and ledger-key against OpenBao
    const walletOut: string[] = [];
    await runWalletKeyAsync([], (text) => walletOut.push(text), { openbao: config });
    expect(walletOut.join('')).toContain('evm 0x');
    await expect(runWalletKeyAsync([], () => {}, { openbao: config })).rejects.toThrow(/already exist/);

    const ledgerOut: string[] = [];
    await runLedgerKeyAsync([], (text) => ledgerOut.push(text), { openbao: config });
    expect(ledgerOut.join('')).toContain('fingerprint ');
    await expect(runLedgerKeyAsync([], () => {}, { openbao: config })).rejects.toThrow(/already exists/);

    const opened = await openOpenBaoStore(config, keys.privateKey);
    expect(opened.GITHUB_TOKEN).toBe('ghp-via-setup');
    expect(opened.DISCO_WALLET_EVM_KEY).toMatch(/^0x[0-9a-f]{64}$/);
    expect(opened.DISCO_WALLET_SOLANA_KEY).toBeTruthy();
    expect(opened.LEDGER_SIGNING_KEY).toBeTruthy();
  });

  it.each(['login', '_meta', 'list', 'EXAMPLE_KEY'])('uses one startup deadline when OpenBao stalls at %s', async (stalled) => {
    const keys = generateKeys(MASTER_KEM);
    const steps = new Map([
      ['health', {}],
      ['login', { auth: { client_token: 'test-token' } }],
      ['_meta', { data: { data: { v: 1, publicKey: keys.publicKey } } }],
      ['list', { data: { keys: ['EXAMPLE_KEY', 'LATER_KEY'] } }],
    ]);
    const seen: string[] = [];
    const signals = new Set<AbortSignal | null | undefined>();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const step = url.searchParams.has('list') ? 'list' : url.pathname.split('/').at(-1)!;
      seen.push(step);
      const signal = init?.signal;
      signals.add(signal);
      if (step === stalled) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      return Response.json(steps.get(step));
    };
    await expect(openOpenBaoStore({
      addr: 'http://127.0.0.1:8200', mount: 'secret', path: 'disco',
      roleId: 'test-role', secretId: 'test-secret', healthTimeoutMs: 100, fetchImpl,
    }, keys.privateKey)).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(seen.at(-1)).toBe(stalled);
    expect(signals.size).toBe(1);
  });

  it('enforces https for non-loopback OpenBao, bounds hung health checks, rolls back partial writes, and falls back to KEYSTORE_KEY_FILE', async () => {
    expect(() => openBaoConfigFromEnv({ OPENBAO_ADDR: 'http://bao.example.com:8200' })).toThrow(/must use https/);
    expect(openBaoConfigFromEnv({ OPENBAO_ADDR: 'https://bao.example.com:8200' })?.addr).toBe(
      'https://bao.example.com:8200',
    );

    const started = Date.now();
    await expect(
      waitForOpenBaoReady({
        addr: 'http://127.0.0.1:8200',
        mount: 'secret',
        path: 'disco',
        healthTimeoutMs: 60,
        pollIntervalMs: 10,
        fetchImpl: (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')));
          }),
      }),
    ).rejects.toThrow(/openbao not ready/);
    expect(Date.now() - started).toBeLessThan(500);

    // Partial multi-key write rolls back earlier keys so retry without --rotate succeeds
    const bao = await startMockBao();
    const keys = generateKeys(MASTER_KEM);
    const config: OpenBaoConfig = { addr: bao.addr, mount: 'secret', path: 'disco', token: bao.token };
    await initOpenBaoStore(config, keys.publicKey);
    const failingConfig: OpenBaoConfig = {
      ...config,
      fetchImpl: (input, init) => {
        if (String(input).endsWith('/DISCO_WALLET_SOLANA_KEY') && init?.method === 'POST') {
          return Promise.resolve(new Response(JSON.stringify({ errors: ['injected failure'] }), { status: 500 }));
        }
        return fetch(input, init);
      },
    };
    await expect(runWalletKeyAsync([], () => {}, { openbao: failingConfig })).rejects.toThrow(/injected failure/);
    await expect(listOpenBaoSecrets(config)).resolves.toEqual([]);

    // CREDENTIALS_DIRECTORY containing only openbao.token falls back to KEYSTORE_KEY_FILE
    const dir = tempDir();
    const credDir = join(dir, 'creds');
    const keyFile = join(dir, 'disco.keystore.key');
    mkdirSync(credDir, { recursive: true });
    writeFileSync(join(credDir, 'openbao.token'), `${bao.token}\n`);
    writeFileSync(keyFile, `${keys.privateKey}\n`);
    await sealIntoOpenBao(config, { OPENROUTER_API_KEY: 'fallback-key-ok' });
    const env: NodeJS.ProcessEnv = {
      OPENBAO_ADDR: bao.addr,
      CREDENTIALS_DIRECTORY: credDir,
      KEYSTORE_KEY_FILE: keyFile,
    };
    await applyKeystore(env, () => {});
    expect(env.OPENROUTER_API_KEY).toBe('fallback-key-ok');
  });
});

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadRuntime } from '../src/fleet/config.js';
import { createHttpServer } from '../src/http/server.js';
import { issueCode, SETUP_KEYS, type SetupDeps } from '../src/http/setup.js';
import { generateKeys } from '../src/keystore/seal.js';
import { createEmptyStore, openStore } from '../src/keystore/store.js';

const servers: Server[] = [];
const tempDirs: string[] = [];

function setupFiles(
  now: () => number = () => 1001,
): { deps: SetupDeps; codeFile: string; secretsFile: string; keystoreFile: string } {
  const directory = mkdtempSync(join(tmpdir(), 'disco-setup-'));
  tempDirs.push(directory);
  const codeFile = join(directory, 'setup-code');
  const secretsFile = join(directory, 'secrets.env');
  const keystoreFile = join(directory, 'keystore.sealed');
  return { deps: { codeFile, secretsFile, keystoreFile, allowed: SETUP_KEYS, now }, codeFile, secretsFile, keystoreFile };
}

async function listen(setup?: SetupDeps): Promise<string> {
  const server = createHttpServer({
    token: 'test-token',
    fleet: {
      bots: [{ name: 'disco', tokenEnv: 'DISCORD_TOKEN_DISCO', role: '', channels: [] }],
      defaults: {
        model: 'test',
        specbases: [],
        linearTeam: null,
        video: {
          producer: 'openrouter/~anthropic/claude-opus-latest',
          photoreal: 'openrouter/meta/muse-video-2',
          pseudoreal: 'openrouter/alibaba/happywan',
          anime: 'kling/kling-4.5-preview',
        },
        image: {
          photoreal: 'openart/muse-image-2',
          pseudoreal: 'openart/wan2-7-image',
          anime: 'openart/kling-image-4',
        },
      },
      concurrency: 1,
    },
    answer: async () => ({ text: 'stub' }),
    ...(setup ? { setup } : {}),
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function submit(url: string, values: Record<string, string>): Promise<Response> {
  return fetch(`${url}/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(values),
  });
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('setup page', () => {
  it('allows the GitHub token to be configured through the sealed setup flow', () => {
    expect(SETUP_KEYS).toContain('GITHUB_TOKEN');
  });

  it('loads setup storage paths relative to DATA_DIR with environment overrides', () => {
    const defaults = loadRuntime({ DATA_DIR: '/srv/disco' });
    expect(defaults.rubricsIssue).toBe('WET-198');
    expect(defaults.setupCodeFile).toBe('/srv/disco/setup-code');
    expect(defaults.secretsFile).toBe('/srv/disco/secrets.env');
    expect(defaults.keystoreFile).toBe('/srv/disco/keystore.sealed');
    expect(defaults.waterPath).toBe('/opt/disco/vendor/water');
    expect(loadRuntime({ DATA_DIR: '/srv/disco', WATER_PATH: '' }).waterPath).toBe('/opt/disco/vendor/water');
    expect(loadRuntime({ DATA_DIR: '/srv/disco', WATER_PATH: '   ' }).waterPath).toBe('/opt/disco/vendor/water');
    expect(loadRuntime({ DATA_DIR: '/srv/disco', KEYSTORE_FILE: '' }).keystoreFile).toBe('/srv/disco/keystore.sealed');
    expect(defaults.openartBin).toBe('openart');
    expect(defaults.openartHome).toBe('/srv/disco/openart');
    const configured = loadRuntime({
      DATA_DIR: '/srv/disco',
      WATER_PATH: '/srv/water',
      SETUP_CODE_FILE: '/run/disco/code',
      SECRETS_FILE: '/run/disco/secrets',
      KEYSTORE_FILE: '/run/disco/keystore',
      KLING_API_KEY: 'kling-test-key',
      OPENART_TOKEN: 'openart-test-token',
      OPENART_BIN: '/opt/openart',
      OPENART_HOME: '/run/openart-home',
      RUBRICS_ISSUE: 'WET-200',
    });
    expect(configured.setupCodeFile).toBe('/run/disco/code');
    expect(configured.waterPath).toBe('/srv/water');
    expect(configured.secretsFile).toBe('/run/disco/secrets');
    expect(configured.keystoreFile).toBe('/run/disco/keystore');
    expect(configured.klingApiKey).toBe('kling-test-key');
    expect(configured.openartToken).toBe('openart-test-token');
    expect(configured.openartBin).toBe('/opt/openart');
    expect(configured.openartHome).toBe('/run/openart-home');
    expect(configured.rubricsIssue).toBe('WET-200');
  });

  it('serves a self-contained form with security headers', async () => {
    const { deps } = setupFiles();
    const url = await listen(deps);
    const response = await fetch(`${url}/setup`);
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-security-policy')).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
    );
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(html).toContain('name="code"');
    expect(html).toContain('name="VERCEL_TOKEN"');
    expect(html).toContain('name="DISCORD_CLIENT_SECRET_DISCO"');
    expect(html).toContain('type="password"');
    expect(html).not.toContain('<script');
  });

  it('saves allowed secrets privately and consumes the code without echoing values', async () => {
    const { deps, codeFile, secretsFile } = setupFiles();
    const code = issueCode(codeFile, 60_000, 1000);
    expect(statSync(codeFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(codeFile, 'utf8')).not.toContain(code);
    const url = await listen(deps);
    const vercelToken = 'vercel-secret-value';
    const discordSecret = 'discord-secret-value';
    const response = await submit(url, {
      code,
      VERCEL_TOKEN: ` ${vercelToken} `,
      DISCORD_CLIENT_SECRET_DISCO: discordSecret,
      UNKNOWN_SECRET: 'ignored-value',
    });
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('Saved: VERCEL_TOKEN, DISCORD_CLIENT_SECRET_DISCO');
    expect(html).not.toContain(vercelToken);
    expect(html).not.toContain(discordSecret);
    expect(html).not.toContain('ignored-value');
    expect(readFileSync(secretsFile, 'utf8')).toBe(
      `VERCEL_TOKEN=${vercelToken}\nDISCORD_CLIENT_SECRET_DISCO=${discordSecret}\n`,
    );
    expect(statSync(secretsFile).mode & 0o777).toBe(0o600);
    expect(existsSync(codeFile)).toBe(false);
  });

  it('seals submitted setup values when a keystore already exists', async () => {
    const { deps, codeFile, secretsFile, keystoreFile } = setupFiles();
    const keys = generateKeys();
    createEmptyStore(keystoreFile, keys.publicKey);
    const code = issueCode(codeFile, 60_000, 1000);
    const url = await listen(deps);
    const vercelToken = 'sealed-vercel-secret';
    const discordSecret = 'sealed-discord-secret';
    const response = await submit(url, {
      code,
      VERCEL_TOKEN: vercelToken,
      DISCORD_CLIENT_SECRET_DISCO: discordSecret,
    });
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('Saved: VERCEL_TOKEN, DISCORD_CLIENT_SECRET_DISCO');
    expect(html).not.toContain(vercelToken);
    expect(html).not.toContain(discordSecret);
    expect(existsSync(secretsFile)).toBe(false);
    expect(openStore(keystoreFile, keys.privateKey)).toEqual({
      VERCEL_TOKEN: vercelToken,
      DISCORD_CLIENT_SECRET_DISCO: discordSecret,
    });
    expect(existsSync(codeFile)).toBe(false);
  });

  it('rejects reuse of a successfully consumed code', async () => {
    const { deps, codeFile } = setupFiles();
    const code = issueCode(codeFile, 60_000, 1000);
    const url = await listen(deps);
    expect((await submit(url, { code, VERCEL_TOKEN: 'first' })).status).toBe(200);
    const reused = await submit(url, { code, VERCEL_TOKEN: 'second' });
    expect(reused.status).toBe(403);
    expect(await reused.text()).toContain('Code invalid or expired');
  });

  it('rejects and removes expired codes', async () => {
    const { deps, codeFile } = setupFiles(() => 1100);
    const code = issueCode(codeFile, 100, 1000);
    const url = await listen(deps);
    const response = await submit(url, { code, VERCEL_TOKEN: 'not-saved' });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('Code invalid or expired');
    expect(existsSync(codeFile)).toBe(false);
  });

  it('deletes the code after five failed attempts', async () => {
    const { deps, codeFile } = setupFiles();
    issueCode(codeFile, 60_000, 1000);
    const url = await listen(deps);
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await submit(url, { code: 'wrong-code' });
      expect(response.status).toBe(403);
      expect(await response.text()).toContain('Code invalid or expired');
      expect(existsSync(codeFile)).toBe(attempt < 4);
    }
  });

  it('preserves unrelated secret lines and replaces existing allowed keys', async () => {
    const { deps, codeFile, secretsFile } = setupFiles();
    writeFileSync(
      secretsFile,
      'KEEP_ME=preserved\nVERCEL_TOKEN=old-vercel\nDISCORD_CLIENT_SECRET_DISCO=old-discord\nOTHER=value\n',
      { mode: 0o600 },
    );
    const code = issueCode(codeFile, 60_000, 1000);
    const url = await listen(deps);
    const response = await submit(url, {
      code,
      VERCEL_TOKEN: 'new-vercel',
      DISCORD_CLIENT_SECRET_DISCO: 'new-discord',
    });
    expect(response.status).toBe(200);
    const lines = readFileSync(secretsFile, 'utf8').trimEnd().split('\n');
    expect(lines).toEqual([
      'KEEP_ME=preserved',
      'OTHER=value',
      'VERCEL_TOKEN=new-vercel',
      'DISCORD_CLIENT_SECRET_DISCO=new-discord',
    ]);
    expect(statSync(secretsFile).mode & 0o777).toBe(0o600);
  });

  it('rejects newline values without writing secrets or consuming the code', async () => {
    const { deps, codeFile, secretsFile } = setupFiles();
    const code = issueCode(codeFile, 60_000, 1000);
    const url = await listen(deps);
    const response = await submit(url, { code, VERCEL_TOKEN: 'first-line\nsecond-line' });
    const html = await response.text();
    expect(response.status).toBe(400);
    expect(html).not.toContain('first-line');
    expect(existsSync(secretsFile)).toBe(false);
    expect(existsSync(codeFile)).toBe(true);
  });

  it('requires form encoding and enforces the request body limit', async () => {
    const { deps, codeFile } = setupFiles();
    const code = issueCode(codeFile, 60_000, 1000);
    const url = await listen(deps);
    const wrongContentType = await fetch(`${url}/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    expect(wrongContentType.status).toBe(400);
    const oversized = await submit(url, { code, VERCEL_TOKEN: 'x'.repeat(16 * 1024) });
    expect(oversized.status).toBe(413);
    expect(existsSync(codeFile)).toBe(true);
  });

  it('returns 404 when setup dependencies are absent', async () => {
    const url = await listen();
    const response = await fetch(`${url}/setup`);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not found' });
  });
});

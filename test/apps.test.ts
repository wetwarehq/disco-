import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appHash, publishApp, setChannelApp } from '../src/apps/publish.js';
import { loadRuntime } from '../src/fleet/config.js';

const tempRoots: string[] = [];

function publicApp(): { root: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), 'disco-apps-'));
  tempRoots.push(root);
  const dir = join(root, 'public-app');
  mkdirSync(dir);
  return { root, dir };
}

function runtime() {
  return loadRuntime({
    APPS_URL: 'https://apps.example/',
    APPS_PUBLISH_TOKEN: 'test-publish-token',
  });
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('appHash', () => {
  it('requires a root index.html, is stable, and skips dotfiles and symlinks', () => {
    const { root, dir } = publicApp();
    expect(appHash(dir)).toBeNull();
    writeFileSync(join(dir, 'index.html'), '<h1>one</h1>');
    writeFileSync(join(dir, 'main.js'), 'start()');
    const first = appHash(dir);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(appHash(dir)).toBe(first);
    writeFileSync(join(dir, '.secret'), 'ignored');
    writeFileSync(join(root, 'outside.txt'), 'outside');
    symlinkSync(join(root, 'outside.txt'), join(dir, 'linked.txt'));
    expect(appHash(dir)).toBe(first);
    writeFileSync(join(dir, 'index.html'), '<h1>two</h1>');
    expect(appHash(dir)).not.toBe(first);
  });
});

describe('publishApp', () => {
  it('uploads sorted files with auth, builds the id and returns the app URL', async () => {
    const { dir } = publicApp();
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), '<h1>hello</h1>');
    writeFileSync(join(dir, 'assets', 'a b.txt'), 'data');
    writeFileSync(join(dir, '.ignored'), 'hidden');
    const hash = appHash(dir)!;
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: input instanceof Request ? input.url : String(input), init });
      return new Response(null, { status: 200 });
    };

    const result = await publishApp(runtime(), 'My Workdir', dir, hash, fetchFn);
    const id = `my-workdir-${hash.slice(0, 10)}`;
    expect(result).toEqual({ id, url: `https://apps.example/a/${id}/`, files: 2 });
    expect(calls.map((call) => call.url)).toEqual([
      `https://apps.example/api/apps/${id}/assets/a%20b.txt`,
      `https://apps.example/api/apps/${id}/index.html`,
    ]);
    for (const call of calls) {
      expect(call.init?.method).toBe('PUT');
      expect(new Headers(call.init?.headers).get('authorization')).toBe('Bearer test-publish-token');
    }
    expect(new Headers(calls[0]!.init?.headers).get('content-type')).toBe('text/plain; charset=utf-8');
    expect(new TextDecoder().decode(calls[1]!.init?.body as Uint8Array)).toBe('<h1>hello</h1>');
  });

  it('rejects file-count and total-size caps before uploading', async () => {
    const tooMany = publicApp();
    writeFileSync(join(tooMany.dir, 'index.html'), 'home');
    for (let i = 0; i < 300; i++) writeFileSync(join(tooMany.dir, `file-${i}.txt`), 'x');
    const fetchFn = vi.fn(async () => new Response(null, { status: 200 })) as typeof fetch;
    await expect(publishApp(runtime(), 'many', tooMany.dir, 'a'.repeat(64), fetchFn)).rejects.toThrow('apps: too large');
    expect(fetchFn).not.toHaveBeenCalled();

    const tooLarge = publicApp();
    writeFileSync(join(tooLarge.dir, 'index.html'), 'home');
    writeFileSync(join(tooLarge.dir, 'large.bin'), Buffer.alloc(25 * 1024 * 1024 + 1));
    await expect(publishApp(runtime(), 'large', tooLarge.dir, 'b'.repeat(64), fetchFn)).rejects.toThrow('apps: too large');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('updates the channel mapping with bearer auth', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: input instanceof Request ? input.url : String(input), init });
      return new Response(null, { status: 200 });
    };
    await setChannelApp(runtime(), '1234567890', 'demo-app', fetchFn);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://apps.example/api/channels/1234567890');
    expect(calls[0]!.init?.method).toBe('PUT');
    expect(new Headers(calls[0]!.init?.headers).get('authorization')).toBe('Bearer test-publish-token');
    expect(calls[0]!.init?.body).toBe(JSON.stringify({ app: 'demo-app' }));
  });
});

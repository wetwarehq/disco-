import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ephemeralFrontendResponse,
  isFrontend,
  saveSnapshot,
  withFrontendEnv,
  withFrontendSandbox,
} from '../src/apps/frontend.js';
import { loadRuntime } from '../src/fleet/config.js';

const roots: string[] = [];

function runtime(env: NodeJS.ProcessEnv = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'disco-frontend-'));
  roots.push(dataDir);
  return loadRuntime({ DATA_DIR: dataDir, ...env });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('frontend routing and runtime', () => {
  it('identifies only simulation and representation as frontend tasks', () => {
    expect(isFrontend('conversation')).toBe(false);
    expect(isFrontend('engineering')).toBe(false);
    expect(isFrontend('simulation')).toBe(true);
    expect(isFrontend('representation')).toBe(true);
  });

  it('refuses app generation in temp mode', () => {
    const response =
      "Temp mode doesn't build apps, since nothing is kept. Send it without the '.' prefix in a server channel.";
    expect(ephemeralFrontendResponse('simulation')).toBe(response);
    expect(ephemeralFrontendResponse('representation')).toBe(response);
    expect(ephemeralFrontendResponse('conversation')).toBeNull();
  });

  it('uses the explicit frontend image or falls back to the Pi image', () => {
    expect(loadRuntime({ PI_SANDBOX_IMAGE: 'shared' }).frontendSandboxImage).toBe('shared');
    expect(loadRuntime({ PI_SANDBOX_IMAGE: 'shared', FRONTEND_SANDBOX_IMAGE: '' }).frontendSandboxImage).toBe('shared');
    expect(loadRuntime({ PI_SANDBOX_IMAGE: 'shared', FRONTEND_SANDBOX_IMAGE: 'frontend' }).frontendSandboxImage).toBe(
      'frontend',
    );
    expect(loadRuntime({}).frontendSandboxImage).toBeUndefined();
  });

  it('provides an absolute temporary work path when enabled', async () => {
    const rt = runtime({ FRONTEND_SANDBOX_IMAGE: 'frontend-image' });
    await withFrontendSandbox(rt, 'workdir', async ({ workPath }) => {
      expect(isAbsolute(workPath)).toBe(true);
      return undefined;
    });
  });

  it('does not call the frontend runner when no sandbox image is configured', async () => {
    const rt = runtime();
    const runner = vi.fn(async () => 'ran');
    await expect(withFrontendSandbox(rt, 'workdir', runner)).resolves.toBeNull();
    expect(runner).not.toHaveBeenCalled();
    expect(existsSync(join(rt.dataDir, 'tmp'))).toBe(false);
  });
});

describe('withFrontendEnv', () => {
  it('seeds public-app from the snapshot and removes the entire temp work path after success', async () => {
    const rt = runtime();
    const snapshot = join(rt.dataDir, 'frontends', 'channel');
    mkdirSync(snapshot, { recursive: true });
    writeFileSync(join(snapshot, 'index.html'), '<h1>snapshot</h1>');
    writeFileSync(join(snapshot, '.legacy'), 'seeded dotfile');
    writeFileSync(join(rt.dataDir, 'outside.txt'), 'outside');
    symlinkSync(join(rt.dataDir, 'outside.txt'), join(snapshot, 'linked.txt'));

    let workPath = '';
    const result = await withFrontendEnv(rt, 'channel', async (env) => {
      workPath = env.workPath;
      expect(env.appDir).toBe(join(workPath, 'public-app'));
      expect(readFileSync(join(env.appDir, 'index.html'), 'utf8')).toBe('<h1>snapshot</h1>');
      expect(readFileSync(join(env.appDir, '.legacy'), 'utf8')).toBe('seeded dotfile');
      expect(existsSync(join(env.appDir, 'linked.txt'))).toBe(false);
      writeFileSync(join(workPath, 'build.log'), 'discarded');
      return 'complete';
    });

    expect(result).toBe('complete');
    expect(existsSync(workPath)).toBe(false);
    expect(existsSync(join(rt.dataDir, 'work', 'channel'))).toBe(false);
  });

  it('removes the temp work path when the callback throws', async () => {
    const rt = runtime();
    let workPath = '';
    await expect(
      withFrontendEnv(rt, 'throwing', async (env) => {
        workPath = env.workPath;
        writeFileSync(join(workPath, 'temporary.txt'), 'discarded');
        throw new Error('callback failed');
      }),
    ).rejects.toThrow('callback failed');
    expect(existsSync(workPath)).toBe(false);
    expect(existsSync(join(rt.dataDir, 'work', 'throwing'))).toBe(false);
  });
});

describe('saveSnapshot', () => {
  it('replaces the prior snapshot and skips dotfiles and symlinks', () => {
    const rt = runtime();
    const appDir = join(rt.dataDir, 'generated');
    mkdirSync(join(appDir, 'assets'), { recursive: true });
    writeFileSync(join(appDir, 'index.html'), '<h1>new</h1>');
    writeFileSync(join(appDir, '.secret'), 'hidden');
    writeFileSync(join(appDir, 'assets', 'image.svg'), '<svg/>');
    writeFileSync(join(appDir, 'assets', '.hidden'), 'hidden nested');
    writeFileSync(join(rt.dataDir, 'target.txt'), 'outside');
    symlinkSync(join(rt.dataDir, 'target.txt'), join(appDir, 'linked.txt'));

    const snapshot = join(rt.dataDir, 'frontends', 'channel');
    mkdirSync(snapshot, { recursive: true });
    writeFileSync(join(snapshot, 'stale.txt'), 'stale');
    saveSnapshot(rt, 'channel', appDir);

    expect(readdirSync(snapshot).sort()).toEqual(['assets', 'index.html']);
    expect(readFileSync(join(snapshot, 'index.html'), 'utf8')).toBe('<h1>new</h1>');
    expect(readFileSync(join(snapshot, 'assets', 'image.svg'), 'utf8')).toBe('<svg/>');
    expect(existsSync(join(snapshot, 'stale.txt'))).toBe(false);
    expect(existsSync(join(snapshot, '.secret'))).toBe(false);
    expect(existsSync(join(snapshot, 'linked.txt'))).toBe(false);
    expect(existsSync(join(snapshot, 'assets', '.hidden'))).toBe(false);
    expect(() => lstatSync(join(snapshot, 'linked.txt'))).toThrow();
  });

  it('preserves the previous snapshot when the file limit is exceeded', () => {
    const rt = runtime();
    const appDir = join(rt.dataDir, 'generated');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, 'index.html'), '<h1>new</h1>');
    for (let i = 0; i < 300; i++) writeFileSync(join(appDir, `file-${i}.txt`), 'x');

    const snapshot = join(rt.dataDir, 'frontends', 'channel');
    mkdirSync(snapshot, { recursive: true });
    writeFileSync(join(snapshot, 'index.html'), '<h1>old</h1>');
    writeFileSync(join(snapshot, 'stale.txt'), 'preserved');

    expect(() => saveSnapshot(rt, 'channel', appDir)).toThrow('app too large to snapshot');
    expect(readFileSync(join(snapshot, 'index.html'), 'utf8')).toBe('<h1>old</h1>');
    expect(readFileSync(join(snapshot, 'stale.txt'), 'utf8')).toBe('preserved');
  });
});

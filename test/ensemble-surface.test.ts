import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { appHash } from '../src/apps/publish.js';
import { FLEET_CONTRACT } from '../src/agent/prompt.js';
import { detectJaxBackend, inspectJaxRuntime } from '../src/ensemble/jax.js';
import { EnsembleManager } from '../src/ensemble/rooms.js';
import {
  PERCIVAL_WORKER_JS,
  defaultEnsembleCells,
  renderEnsembleSurfaceHtml,
  writeEnsembleSurface,
} from '../src/ensemble/surface.js';

describe('jax-js [Aa] runtime adapter', () => {
  it('detects backend preference webgpu > wasm > cpu', () => {
    expect(detectJaxBackend({ hasWebGpu: true, hasWasm: true })).toBe('webgpu');
    expect(detectJaxBackend({ hasWebGpu: false, hasWasm: true })).toBe('wasm');
    expect(detectJaxBackend({ hasWebGpu: false, hasWasm: false })).toBe('cpu');
  });

  it('gracefully reports optional @jax-js/jax availability', async () => {
    const missing = await inspectJaxRuntime(async () => {
      throw new Error('not installed');
    });
    expect(missing.available).toBe(false);
    expect(missing.packageName).toBe('@jax-js/jax');

    const present = await inspectJaxRuntime(async () => ({ numpy: {}, grad: () => {} }));
    expect(present.available).toBe(true);
  });

  it('includes @jax-js/jax and Percival zero-CDN guidance in FLEET_CONTRACT', () => {
    expect(FLEET_CONTRACT).toContain('@jax-js/jax');
    expect(FLEET_CONTRACT).toContain('[A2H]');
  });
});

describe('percival [A2H] + jax-js [Aa] Activity surface', () => {
  it('renders mobile-first, zero-CDN HTML with Datalog worker, JAX pane, and proxied pad/sshx', () => {
    const manager = new EnsembleManager({
      dbPath: ':memory:',
      publicBaseUrl: 'https://apps.getwetware.xyz',
    });
    const room = manager.create({ channelId: '100', topic: 'Fluid Sim', createdBy: 'mc', roomId: 'ens-surf1' });
    const withSshx = manager.updateFields('ens-surf1', {
      sshxUrl: 'https://apps.getwetware.xyz/ensemble/sshx/s/abc#k',
    })!;
    const cells = defaultEnsembleCells(withSshx);
    expect(cells.map((c) => c.kind)).toEqual(['markdown', 'datalog', 'jax', 'plot']);

    const html = renderEnsembleSurfaceHtml({ room: withSshx, cells });
    expect(html).toContain('viewport-fit=cover');
    expect(html).toContain('100dvh');
    expect(html).toContain('safe-area-inset-top');
    expect(html).toContain('prefers-reduced-motion');
    expect(html).toContain('/ensemble/pad/');
    // Never leak writable sshx credentials in published static HTML
    expect(html).not.toContain('/ensemble/sshx/s/abc#k');
    expect(html).toContain('sshx-url-input');
    expect(html).toContain("new Worker('./worker.js')");
    // Zero external CDN script/link tags
    expect(html).not.toMatch(/<script[^>]+src="https?:\/\//i);
    expect(html).not.toMatch(/<link[^>]+href="https?:\/\//i);
    // Inline notebook script must parse cleanly in JS
    const scriptMatch = html.match(/<script>\s*([\s\S]*?)<\/script>/);
    expect(scriptMatch?.[1]).toBeTruthy();
    expect(() => new Function(scriptMatch?.[1] ?? '')).not.toThrow();
    expect(PERCIVAL_WORKER_JS).toContain('self.onmessage');
    // Verify Datalog worker projects head arguments and evaluates multi-hop derived rules
    let workerResult: { ok: boolean; derived: Array<{ predicate: string; args: string[] }> } | undefined;
    const mockSelf: { onmessage?: (e: { data: unknown }) => void; postMessage: (m: unknown) => void } = {
      postMessage: (m) => {
        workerResult = m as typeof workerResult;
      },
    };
    new Function('self', PERCIVAL_WORKER_JS)(mockSelf);
    mockSelf.onmessage?.({
      data: {
        id: 'facts',
        source: [
          'participant("alice", 1).',
          'edge("a", "b", "c").',
          'member_name(Name) :- participant(Name, _).',
          'highlighted(Name) :- member_name(Name).',
          'has_edge(X) :- edge(X, _, _).',
        ].join('\n'),
      },
    });
    expect(workerResult?.ok).toBe(true);
    expect(workerResult?.derived).toEqual([
      { predicate: 'member_name', args: ['alice'] },
      { predicate: 'highlighted', args: ['alice'] },
      { predicate: 'has_edge', args: ['a'] },
    ]);
    // Unbound head variable must error instead of emitting empty facts
    let errResult: { ok: boolean; error?: string } | undefined;
    mockSelf.postMessage = (m) => {
      errResult = m as typeof errResult;
    };
    mockSelf.onmessage?.({
      data: {
        id: 'bad',
        source: 'participant("alice", 1).\nbad(Missing) :- participant(Name, _).',
      },
    });
    expect(errResult?.ok).toBe(false);
    expect(errResult?.error).toContain('Unbound variable');
    manager.closeDb();
  });

  it('writes a publishable static Activity bundle compatible with appHash and persists percivalAppId', async () => {
    const manager = new EnsembleManager({
      dbPath: ':memory:',
      publicBaseUrl: 'https://apps.getwetware.xyz',
    });
    manager.create({ channelId: '100', topic: 'Notebook', createdBy: 'mc', roomId: 'ens-surf2' });

    const tmp = mkdtempSync(join(tmpdir(), 'disco-surf-test-'));
    try {
      const room = manager.get('ens-surf2')!;
      const written = writeEnsembleSurface(tmp, { room });
      expect(written.files).toEqual(['index.html', 'worker.js', 'notebook.json']);
      expect(existsSync(join(tmp, 'index.html'))).toBe(true);
      expect(readFileSync(join(tmp, 'notebook.json'), 'utf8')).toContain('ens-surf2');
      expect(appHash(tmp)).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    const published = await manager.publishSurface('ens-surf2', async (dir) => {
      expect(appHash(dir)).toMatch(/^[0-9a-f]{64}$/);
      return { id: 'ens-surf2-a1b2c3d4', url: 'https://apps.getwetware.xyz/a/ens-surf2-a1b2c3d4/' };
    });
    expect(published.appId).toBe('ens-surf2-a1b2c3d4');
    expect(published.room.percivalAppId).toBe('ens-surf2-a1b2c3d4');
    manager.closeDb();
  });
});

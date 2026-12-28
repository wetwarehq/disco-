import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { COMMANDS } from '../src/discord/commands.js';
import { buildDag, downstreamCells, evaluateNotebook } from '../src/notebook/dag.js';
import {
  applyRoomOp,
  applyTextOp,
  createRoomState,
  diffToTextOp,
  transformCursor,
  transformTextOp,
  type TextOp,
} from '../src/notebook/ot.js';
import { renderNotebookEvalWorkerJs, renderNotebookRuntimeJs, writeNotebookBundle } from '../src/notebook/bundle.js';
import type { NotebookSpec } from '../src/notebook/types.js';
import { appHash, publishApp, setChannelApp } from '../src/apps/publish.js';
import type { Runtime } from '../src/fleet/config.js';
import {
  germinateNotebook,
  normalizeNotebookSpec,
  validateNotebookSpec,
  type AnalyseStage,
} from '../src/tools/analyse.js';
import { handle, type Env, type R2Like } from '../apps/worker/src/handler.js';

function sampleNotebook(): NotebookSpec {
  return {
    version: 1,
    title: 'Latency Budget Analysis',
    summary: 'Reactive model of service latency across stages.',
    cells: [
      {
        id: 'graph',
        title: 'Latency Chart',
        kind: 'code',
        source: `return ui.graph({
          type: 'bar',
          title: 'Stage Latency (ms)',
          series: [{ name: 'p95', points: rows.map(r => ({ x: r.stage, y: r.ms })) }],
        });`,
      },
      {
        id: 'params',
        title: 'Parameters & Data',
        kind: 'code',
        source: `const scale = ui.slider('scale', { label: 'Load Factor', min: 1, max: 5, step: 0.5, defaultValue: 2 });
const rows = [
  { stage: 'edge', ms: 10 * scale },
  { stage: 'worker', ms: 25 * scale },
  { stage: 'db', ms: 40 * scale },
];
return ui.table(rows, { title: 'Stage Breakdown' });`,
      },
      {
        id: 'diagram',
        title: 'Request Flow',
        kind: 'code',
        source: `return ui.diagram({
          title: 'Pipeline',
          layout: 'LR',
          nodes: [
            { id: 'c', label: 'Client', kind: 'start' },
            { id: 'w', label: 'Worker', kind: 'default' },
            { id: 'd', label: 'DO SQLite', kind: 'data' },
          ],
          edges: [
            { from: 'c', to: 'w', label: 'WSS' },
            { from: 'w', to: 'd', label: 'OT' },
          ],
        });`,
      },
    ],
  };
}

describe('Marimo reactive DAG engine (WET-133)', () => {
  it('topologically orders out-of-order cells and computes downstream outputs reactively', () => {
    const spec = sampleNotebook();
    const dag = buildDag(spec.cells);
    expect(dag.cycles).toEqual([]);
    expect(dag.duplicateDefs).toEqual([]);
    expect(dag.order.indexOf('params')).toBeLessThan(dag.order.indexOf('graph'));
    expect(downstreamCells(dag, ['params'])).toEqual(['params', 'graph']);

    const run1 = evaluateNotebook(spec.cells, {});
    expect(run1.results.get('params')?.error).toBeUndefined();
    expect(run1.results.get('graph')?.error).toBeUndefined();
    expect(run1.results.get('diagram')?.error).toBeUndefined();
    const g1 = run1.results.get('graph')?.value as { __kind: string; series: { points: { y: number }[] }[] };
    expect(g1.__kind).toBe('graph');
    expect(g1.series[0]?.points[0]?.y).toBe(20);

    // Updating the reactive slider control recomputes downstream cells.
    const run2 = evaluateNotebook(spec.cells, { scale: 4 });
    const g2 = run2.results.get('graph')?.value as { __kind: string; series: { points: { y: number }[] }[] };
    expect(g2.series[0]?.points[0]?.y).toBe(40);
  });

  it('detects dependency cycles cleanly', () => {
    const dag = buildDag([
      { id: 'a', title: 'A', kind: 'code', source: 'const x = y + 1;' },
      { id: 'b', title: 'B', kind: 'code', source: 'const y = x + 1;' },
    ]);
    expect(dag.cycles.length).toBeGreaterThan(0);
    expect(dag.cycles[0]).toEqual(expect.arrayContaining(['a', 'b']));
  });

  it('detects duplicate top-level variable definitions', () => {
    const dag = buildDag([
      { id: 'a', title: 'A', kind: 'code', source: 'const total = 10;' },
      { id: 'b', title: 'B', kind: 'code', source: 'const total = 20;' },
    ]);
    expect(dag.duplicateDefs).toEqual([{ variable: 'total', cells: ['a', 'b'] }]);
  });

  it('blocks access to host globals in cell execution', () => {
    const res = evaluateNotebook([
      {
        id: 'sec',
        title: 'Security',
        kind: 'code',
        source: 'const leaked = [typeof process, typeof fetch, typeof window, typeof globalThis]; return leaked;',
      },
    ]);
    expect(res.results.get('sec')?.error).toBeUndefined();
    expect(res.results.get('sec')?.value).toEqual(['undefined', 'undefined', 'undefined', 'undefined']);
  });
});

describe('Rustpad OT engine (WET-134)', () => {
  it('satisfies TP1 convergence for concurrent text operations', () => {
    const cases: { doc: string; a: TextOp; b: TextOp }[] = [
      { doc: 'const x = 1;', a: [-5, 'let', 7], b: [11, '00', 1] },
      { doc: 'abcdef', a: [2, 'XY', 4], b: [2, 'Z', 4] },
      { doc: 'abcdef', a: [1, -3, 2], b: [2, -2, 2] },
      { doc: 'hello world', a: [5, ' reactive', 6], b: [6, -5, 'marimo'] },
    ];
    for (const { doc, a, b } of cases) {
      const [aPrime, bPrime] = transformTextOp(a, b);
      const ab = applyTextOp(applyTextOp(doc, a), bPrime);
      const ba = applyTextOp(applyTextOp(doc, b), aPrime);
      expect(ab).toBe(ba);
    }
  });

  it('round-trips diffToTextOp and transforms cursor positions', () => {
    const before = 'const rate = 10;\nreturn rate * 2;';
    const after = 'const rate = 250;\nreturn rate * 2;';
    const op = diffToTextOp(before, after);
    expect(applyTextOp(before, op)).toBe(after);
    expect(transformCursor(before.length, op)).toBe(after.length);
  });

  it('merges concurrent room text ops and structural ops cleanly', () => {
    const room = createRoomState(sampleNotebook());
    const baseCell = room.spec.cells.find((c) => c.id === 'params')!;
    const origLen = baseCell.source.length;

    // Peer 1 appends a comment at the end while Peer 2 prepends a comment at the start at the same revision.
    const r1 = applyRoomOp(room, 0, 'p1', { type: 'text', cellId: 'params', op: [origLen, '\n// end'] });
    const r2 = applyRoomOp(room, 0, 'p2', { type: 'text', cellId: 'params', op: ['// start\n', origLen] });
    expect(r1.revision).toBe(1);
    expect(r2.revision).toBe(2);
    expect(baseCell.source.startsWith('// start\n')).toBe(true);
    expect(baseCell.source.endsWith('\n// end')).toBe(true);

    // Control update + add/delete cell.
    applyRoomOp(room, 2, 'p1', { type: 'control', key: 'scale', value: 3.5 });
    expect(room.spec.controls?.scale).toBe(3.5);
    applyRoomOp(room, 3, 'p2', {
      type: 'add_cell',
      cell: { id: 'notes', title: 'Notes', kind: 'markdown', source: '## Summary' },
    });
    expect(room.spec.cells.some((c) => c.id === 'notes')).toBe(true);
    applyRoomOp(room, 4, 'p1', { type: 'delete_cell', cellId: 'notes' });
    expect(room.spec.cells.some((c) => c.id === 'notes')).toBe(false);
  });
});

describe('Static Activity notebook bundle & germination', () => {
  it('writes a zero-CDN static bundle with valid browser JavaScript', () => {
    const dir = mkdtempSync(join(tmpdir(), 'disco-nb-'));
    try {
      writeNotebookBundle(dir, sampleNotebook());
      const html = readFileSync(join(dir, 'index.html'), 'utf8');
      const runtime = readFileSync(join(dir, 'runtime.js'), 'utf8');
      const evalWorker = readFileSync(join(dir, 'eval-worker.js'), 'utf8');
      const specJson = JSON.parse(readFileSync(join(dir, 'notebook.json'), 'utf8')) as NotebookSpec;
      expect(html).toContain('./runtime.js');
      expect(html).not.toMatch(/https?:\/\/(cdn|unpkg|jsdelivr|esm\.sh)/i);
      expect(runtime).toContain('/api/notebooks/');
      expect(runtime).toContain('./eval-worker.js');
      expect(runtime).toContain('CELL_TIMEOUT_MS');
      expect(runtime).toContain('WS_CONNECT_TIMEOUT_MS');
      expect(runtime).toContain('MAX_WS_RETRIES');
      expect(evalWorker).toContain('self.onmessage');
      expect(specJson.title).toBe('Latency Budget Analysis');
      // Verify runtime and worker JS parse cleanly as valid JavaScript.
      expect(() => new Function(renderNotebookRuntimeJs())).not.toThrow();
      expect(() => new Function(renderNotebookEvalWorkerJs())).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('germinates a validated notebook and repairs invalid first-pass output', async () => {
    const badSpec = {
      version: 1,
      title: 'Broken',
      summary: 'Has syntax error',
      cells: [{ id: 'c1', title: 'C1', kind: 'code', source: 'const x = (; return x;' }],
    };
    const goodSpec = sampleNotebook();
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(badSpec) } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: '```json\n' + JSON.stringify(goodSpec) + '\n```' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

    const res = await germinateNotebook(
      { subject: 'Analyse service latency' },
      { apiKey: 'test-key', model: 'anthropic/claude-sonnet-4.5', fetchFn: fetchFn as typeof fetch },
    );
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(validateNotebookSpec(res.spec)).toEqual([]);
    expect(res.spec.title).toBe('Latency Budget Analysis');
  });

  it('registers /analyse slash command with subject, target, and data options', () => {
    const analyseCmd = COMMANDS.find((c) => c.name === 'analyse');
    expect(analyseCmd).toBeDefined();
    const names = (analyseCmd?.options ?? []).map((o) => o.name);
    expect(names).toEqual(['subject', 'target', 'data']);
  });

  it('normalizes malformed cell IDs into safe unique identifiers', () => {
    const spec = normalizeNotebookSpec(
      {
        title: 'Test',
        summary: 'Summary',
        cells: [
          { id: 'bad id!', title: 'One', kind: 'code', source: 'const a = 1; return a;' },
          { id: 'cell_1', title: 'Two', kind: 'code', source: 'const b = a + 1; return b;' },
        ],
      },
      'Fallback',
    );
    expect(spec.cells[0]?.id).toBe('cell_1');
    expect(spec.cells[1]?.id).toBe('cell_1_2');
  });

  it('caps reasoning, sets json response_format, and falls back on primary model timeout', async () => {
    const goodSpec = sampleNotebook();
    const stages: AnalyseStage[] = [];
    const seenBodies: Record<string, unknown>[] = [];
    const fetchFn = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seenBodies.push(parsed);
      if (parsed.model === '~x-ai/grok-latest') {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(goodSpec) } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const res = await germinateNotebook(
      { subject: 'Analyse latency' },
      {
        apiKey: 'test-key',
        model: 'openrouter/~x-ai/grok-latest',
        fallbackModel: 'openrouter/~google/gemini-helium-latest',
        onProgress: (stage) => {
          stages.push(stage);
        },
        fetchFn: fetchFn as typeof fetch,
      },
    );

    expect(res.spec.title).toBe('Latency Budget Analysis');
    expect(stages).toEqual(['germinating']);
    expect(seenBodies).toHaveLength(2);
    expect(seenBodies[0]).toMatchObject({
      model: '~x-ai/grok-latest',
      reasoning: { effort: 'low', exclude: true },
      response_format: { type: 'json_object' },
      max_tokens: 8000,
    });
    expect(seenBodies[1]?.model).toBe('~google/gemini-helium-latest');
  });

  it('retries without response_format when OpenRouter returns 400', async () => {
    const goodSpec = sampleNotebook();
    const seenBodies: Record<string, unknown>[] = [];
    const fetchFn = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seenBodies.push(parsed);
      if (seenBodies.length === 1) {
        return new Response('bad request', { status: 400 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(goodSpec) } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const res = await germinateNotebook(
      { subject: 'Analyse latency' },
      { apiKey: 'test-key', model: 'anthropic/claude-sonnet-4.5', fetchFn: fetchFn as typeof fetch },
    );

    expect(res.spec.title).toBe('Latency Budget Analysis');
    expect(seenBodies).toHaveLength(2);
    expect(seenBodies[0]?.response_format).toEqual({ type: 'json_object' });
    expect(seenBodies[0]?.reasoning).toEqual({ effort: 'low', exclude: true });
    expect(seenBodies[1]?.response_format).toBeUndefined();
    expect(seenBodies[1]?.reasoning).toBeUndefined();
  });

  it('passes AbortSignal timeout on publishApp and setChannelApp fetches', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disco-pub-'));
    try {
      writeNotebookBundle(dir, sampleNotebook());
      const hash = appHash(dir)!;
      const signals: (AbortSignal | null | undefined)[] = [];
      const fetchFn = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        signals.push(init?.signal);
        return new Response('ok', { status: 200 });
      });
      const rt = {
        appsUrl: 'https://apps.getwetware.xyz',
        appsToken: 'tok',
      } as unknown as Runtime;

      const published = await publishApp(rt, 'notebook', dir, hash, fetchFn as typeof fetch, 5000);
      expect(published.files).toBe(4);
      await setChannelApp(rt, '12345', published.id, fetchFn as typeof fetch, 5000);
      expect(signals).toHaveLength(5);
      for (const s of signals) expect(s).toBeInstanceOf(AbortSignal);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('eval-worker.js runs cells, sanitizes outputs, and blocks worker globals', () => {
    const posted: unknown[] = [];
    const fakeSelf: { onmessage?: (ev: { data: unknown }) => void; postMessage: (m: unknown) => void } = {
      postMessage: (m) => posted.push(m),
    };
    const runner = new Function('self', renderNotebookEvalWorkerJs()) as (s: typeof fakeSelf) => void;
    runner(fakeSelf);
    expect(typeof fakeSelf.onmessage).toBe('function');

    fakeSelf.onmessage!({
      data: {
        runId: 1,
        order: ['sec'],
        skipIds: [],
        controls: {},
        cells: [
          {
            id: 'sec',
            kind: 'code',
            source: '',
            rewritten:
              'const leaked = [typeof postMessage, typeof fetch, typeof importScripts, typeof self]; return { __value: leaked, __exports: {} };',
          },
        ],
      },
    });

    const cellDone = posted.find((m) => (m as { type?: string }).type === 'cell_done') as {
      result?: { value?: unknown; error?: string };
    };
    expect(cellDone?.result?.error).toBeUndefined();
    expect(cellDone?.result?.value).toEqual(['undefined', 'undefined', 'undefined', 'undefined']);
  });
});

describe('Worker /api/notebooks routes', () => {
  function memoryBucket(initial: Record<string, string> = {}): R2Like {
    const store = new Map<string, Uint8Array>(
      Object.entries(initial).map(([k, v]) => [k, new TextEncoder().encode(v)]),
    );
    return {
      async head(key) {
        const bytes = store.get(key);
        return bytes ? { size: bytes.byteLength, httpMetadata: { contentType: 'application/json' } } : null;
      },
      async get(key) {
        const bytes = store.get(key);
        if (!bytes) return null;
        return {
          body: new ReadableStream({
            start(c) {
              c.enqueue(bytes);
              c.close();
            },
          }),
          size: bytes.byteLength,
          httpMetadata: { contentType: 'application/json' },
        };
      },
      async put(key, value) {
        const bytes = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value));
        store.set(key, bytes);
      },
    };
  }

  it('falls back to R2 notebook.json for /state when NOTEBOOK_ROOMS is not bound', async () => {
    const env: Env = {
      BUCKET: memoryBucket({ 'apps/notebook-abc/notebook.json': JSON.stringify(sampleNotebook()) }),
      PUBLISH_TOKEN: 'tok',
      DISCORD_CLIENT_ID: '123',
      DISCO_URL: 'https://disco.getwetware.xyz',
    };
    const res = await handle(new Request('https://apps.getwetware.xyz/api/notebooks/notebook-abc/state'), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { revision: number; spec: NotebookSpec };
    expect(body.revision).toBe(0);
    expect(body.spec.title).toBe('Latency Budget Analysis');

    const wsRes = await handle(new Request('https://apps.getwetware.xyz/api/notebooks/notebook-abc/ws'), env);
    expect(wsRes.status).toBe(503);
  });

  it('forwards /api/notebooks/:id/state and /ws to NOTEBOOK_ROOMS Durable Object', async () => {
    const stubFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ revision: 3, peers: [] }), { status: 200 }));
    const idFromName = vi.fn((name: string) => `do:${name}`);
    const env: Env = {
      BUCKET: memoryBucket(),
      PUBLISH_TOKEN: 'tok',
      DISCORD_CLIENT_ID: '123',
      DISCO_URL: 'https://disco.getwetware.xyz',
      NOTEBOOK_ROOMS: {
        idFromName,
        get: () => ({ fetch: stubFetch }),
      },
    };
    const res = await handle(new Request('https://apps.getwetware.xyz/api/notebooks/notebook-xyz/state'), env);
    expect(res.status).toBe(200);
    expect(idFromName).toHaveBeenCalledWith('notebook-xyz');
    expect(stubFetch).toHaveBeenCalledTimes(1);
    const forwardedReq = stubFetch.mock.calls[0]?.[0] as Request;
    expect(new URL(forwardedReq.url).searchParams.get('appId')).toBe('notebook-xyz');
  });
});

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { GitHubReader } from '../src/context/github.js';
import { LinearDigest, selectIssues } from '../src/context/linear.js';
import { parseIndex, parseNodes, rank } from '../src/context/og.js';
import { loadSpecbase, routeIndex, selectNodes, SpecbaseCache } from '../src/context/specbase.js';
import { classify } from '../src/router/classify.js';

const OG = `::meta
title: t
::end

::index
# id | type | scope | conf | keywords
serve | stage | all | 1.00 | http, get, render
seal | stage | all | 1.00 | join, root
::end

::node [id=serve type=stage confidence=1.00]
::full
Load docs/serve.md.
::end
::end

::node [id=seal type=stage confidence=1.00]
::full
Load docs/seal.md.
::end
::end
`;

const gh = (files: Record<string, string>, calls: string[] = []) =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).split('/contents/')[1]!;
    calls.push(path);
    const h = init?.headers as Record<string, string>;
    if (!(path in files)) return new Response('', { status: 404 });
    if (h['if-none-match'] === '"e"') return new Response(null, { status: 304 });
    return new Response(files[path], { headers: { etag: '"e"' } });
  }) as typeof fetch;

const specbaseFetch = (
  calls: string[],
  router: () => string,
  wait: () => Promise<void> = async () => {},
  shouldFail: () => boolean = () => false,
) =>
  (async (url: string | URL | Request) => {
    const path = String(url).split('/contents/')[1]!;
    calls.push(path);
    if (shouldFail()) throw new Error('offline');
    await wait();
    if (path === 'ooc/r.og') return new Response(OG);
    if (path === 'docs/read-repository.md') return new Response(router());
    return new Response('', { status: 404 });
  }) as typeof fetch;

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe('og', () => {
  it('parses the index and nodes, and ranks by keyword', () => {
    const rows = parseIndex(OG);
    expect(rows.map((r) => r.id)).toEqual(['serve', 'seal']);
    expect(parseNodes(OG).get('seal')!.body).toContain('docs/seal.md');
    expect(parseNodes(OG).get('serve')!.body).not.toContain('seal');
    expect(rank(rows, 'how do I render over http?')[0]!.row.id).toBe('serve');
    expect(rank(rows, 'unrelated')).toEqual([]);
  });
});

describe('specbase', () => {
  it('loads router + index, selects only matching nodes, and revalidates with ETags', async () => {
    const reader = new GitHubReader('t', gh({ 'ooc/r.og': OG, 'SPEC.md': 'the spec' }));
    const s = await loadSpecbase(reader, 'o/r');
    expect(s.router).toBe('the spec');
    expect(routeIndex(s)).toContain('serve | stage | http, get, render');
    expect(routeIndex(s)).not.toContain('docs/serve.md');
    expect(selectNodes(s, 'join the root')).toHaveLength(1);
    expect(selectNodes(s, 'nothing relevant')).toEqual([]);
    expect(selectNodes(s, 'x', ['serve'])[0]).toContain('docs/serve.md');
    expect((await loadSpecbase(reader, 'o/r')).rows).toHaveLength(2);
  });

  it('uses README as a router only when both router files are missing', async () => {
    const calls: string[] = [];
    const reader = new GitHubReader('t', gh({ 'README.md': 'readme router' }, calls));

    expect((await loadSpecbase(reader, 'o/r')).router).toBe('readme router');
    expect(calls).toEqual(['ooc/r.og', 'docs/read-repository.md', 'SPEC.md', 'README.md']);
  });

  it.each([
    ['docs/read-repository.md', 'router text'],
    ['SPEC.md', 'spec text'],
  ])('does not request README when %s exists', async (path, contents) => {
    const calls: string[] = [];
    const reader = new GitHubReader('t', gh({ [path]: contents }, calls));

    expect((await loadSpecbase(reader, 'o/r')).router).toBe(contents);
    expect(calls).toHaveLength(3);
    expect(calls).not.toContain('README.md');
  });

  it('serves fresh values and coalesces stale refreshes without blocking', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disco-specbase-cache-'));
    const calls: string[] = [];
    let version = 'old';
    let now = 0;
    let waitForRefresh: Promise<void> | undefined;
    const cache = new SpecbaseCache(
      new GitHubReader('t', specbaseFetch(calls, () => `router: ${version}`, () => waitForRefresh ?? Promise.resolve())),
      dir,
      100,
      () => now,
    );

    expect((await cache.get('o/r')).router).toBe('router: old');
    expect((await cache.get('o/r')).router).toBe('router: old');
    expect(calls).toHaveLength(3);

    version = 'new';
    now = 101;
    const refresh = deferred();
    waitForRefresh = refresh.promise;
    const stale = await Promise.all([cache.get('o/r'), cache.get('o/r'), cache.get('o/r')]);
    expect(stale.map((value) => value.router)).toEqual(['router: old', 'router: old', 'router: old']);
    expect(calls).toHaveLength(6);

    refresh.resolve();
    await vi.waitFor(async () => expect((await cache.get('o/r')).router).toBe('router: new'));
    expect(calls).toHaveLength(6);
  });

  it('returns a disk warm start before its background refresh finishes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disco-specbase-warm-'));
    const firstCalls: string[] = [];
    await new SpecbaseCache(new GitHubReader('t', specbaseFetch(firstCalls, () => 'router: disk')), dir).get('o/r');

    const calls: string[] = [];
    const refresh = deferred();
    const cache = new SpecbaseCache(
      new GitHubReader('t', specbaseFetch(calls, () => 'router: refreshed', () => refresh.promise)),
      dir,
    );
    expect((await cache.get('o/r')).router).toBe('router: disk');
    expect(calls).toHaveLength(3);

    refresh.resolve();
    await vi.waitFor(async () => expect((await cache.get('o/r')).router).toBe('router: refreshed'));
  });

  it('keeps a stale value and warns when refresh fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disco-specbase-failed-'));
    const calls: string[] = [];
    let now = 0;
    let fail = false;
    const cache = new SpecbaseCache(
      new GitHubReader('t', specbaseFetch(calls, () => 'router: old', undefined, () => fail)),
      dir,
      100,
      () => now,
    );
    expect((await cache.get('o/r')).router).toBe('router: old');
    now = 101;
    fail = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await cache.get('o/r')).router).toBe('router: old');
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('specbase cache refresh failed')));
      now = 0;
      expect((await cache.get('o/r')).router).toBe('router: old');
    } finally {
      warn.mockRestore();
    }
  });

  it('ignores corrupt disk data and blocks on the first valid load', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disco-specbase-corrupt-'));
    writeFileSync(join(dir, 'o__r.json'), '{');
    const calls: string[] = [];
    const cache = new SpecbaseCache(new GitHubReader('t', specbaseFetch(calls, () => 'router: loaded')), dir);
    expect((await cache.get('o/r')).router).toBe('router: loaded');
    expect(calls).toHaveLength(3);
    expect(JSON.parse(readFileSync(join(dir, 'o__r.json'), 'utf8')).repo).toBe('o/r');
  });
});

describe('linear', () => {
  const issue = (identifier: string, title: string) => ({ identifier, title, description: 'd', state: { name: 'Todo' }, parent: null });
  const response = (nodes: ReturnType<typeof issue>[]) => Response.json({ data: { issues: { nodes } } });
  it('caches the digest and selects only relevant issues', async () => {
    let calls = 0;
    const f = (async () => {
      calls++;
      return Response.json({ data: { issues: { nodes: [issue('WET-198', 'disco fleet'), issue('WET-1', 'payments ledger')] } } });
    }) as typeof fetch;
    const d = new LinearDigest('k', 'WET', f);
    const all = await d.issues();
    await d.issues();
    expect(calls).toBe(1);
    expect(selectIssues(all, 'status of wet-198?').map((i) => i.identifier)).toEqual(['WET-198']);
    expect(selectIssues(all, 'fix the ledger').map((i) => i.identifier)).toEqual(['WET-1']);
    expect(selectIssues(all, 'hello there')).toEqual([]);
  });

  it('returns stale issues while one background refresh updates the cache', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disco-linear-cache-'));
    const cachePath = join(dir, 'linear-WET.json');
    let now = 0;
    let nodes = [issue('WET-1', 'old issue')];
    let calls = 0;
    let waitForRefresh: Promise<void> | undefined;
    const f = (async () => {
      calls++;
      if (waitForRefresh) await waitForRefresh;
      return response(nodes);
    }) as typeof fetch;
    const digest = new LinearDigest('k', 'WET', f, 100, { cachePath, now: () => now });

    expect((await digest.issues()).map((item) => item.identifier)).toEqual(['WET-1']);
    expect((await digest.issues()).map((item) => item.identifier)).toEqual(['WET-1']);
    expect(calls).toBe(1);

    now = 101;
    nodes = [issue('WET-2', 'new issue')];
    const refresh = deferred();
    waitForRefresh = refresh.promise;
    const stale = await Promise.all([digest.issues(), digest.issues(), digest.issues()]);
    expect(stale.map((items) => items.map((item) => item.identifier))).toEqual([['WET-1'], ['WET-1'], ['WET-1']]);
    expect(calls).toBe(2);

    refresh.resolve();
    await vi.waitFor(async () => expect((await digest.issues()).map((item) => item.identifier)).toEqual(['WET-2']));
    expect(calls).toBe(2);
  });

  it('serves persisted issues before a warm-start refresh completes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disco-linear-warm-'));
    const cachePath = join(dir, 'linear-WET.json');
    await new LinearDigest('k', 'WET', (async () => response([issue('WET-1', 'disk issue')])) as typeof fetch, 100, {
      cachePath,
    }).issues();

    const refresh = deferred();
    let calls = 0;
    const digest = new LinearDigest(
      'k',
      'WET',
      (async () => {
        calls++;
        await refresh.promise;
        return response([issue('WET-2', 'refreshed issue')]);
      }) as typeof fetch,
      100,
      { cachePath },
    );
    expect((await digest.issues()).map((item) => item.identifier)).toEqual(['WET-1']);
    expect(calls).toBe(1);

    refresh.resolve();
    await vi.waitFor(async () => expect((await digest.issues()).map((item) => item.identifier)).toEqual(['WET-2']));
  });

  it('keeps a stale digest and warns when refresh fails', async () => {
    let now = 0;
    let fail = false;
    const f = (async () => {
      if (fail) throw new Error('offline');
      return response([issue('WET-1', 'old issue')]);
    }) as typeof fetch;
    const digest = new LinearDigest('k', 'WET', f, 100, { now: () => now });
    expect((await digest.issues()).map((item) => item.identifier)).toEqual(['WET-1']);
    now = 101;
    fail = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await digest.issues()).map((item) => item.identifier)).toEqual(['WET-1']);
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('linear cache refresh failed')));
      now = 0;
      expect((await digest.issues()).map((item) => item.identifier)).toEqual(['WET-1']);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('classify', () => {
  const rows = parseIndex(OG);
  const reply = (content: string, status = 200) => (async () => Response.json({ choices: [{ message: { content } }] }, { status })) as typeof fetch;
  it('keeps only known ids and never throws', async () => {
    const o = { apiKey: 'k', model: 'm' };
    expect(await classify('q', rows, { ...o, fetchFn: reply('Sure: ["seal", "made-up"]') })).toEqual(['seal']);
    expect(await classify('q', rows, { ...o, fetchFn: reply('no json') })).toEqual([]);
    expect(await classify('q', rows, { ...o, fetchFn: reply('[]', 500) })).toEqual([]);
  });
});

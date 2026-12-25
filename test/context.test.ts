import { describe, expect, it } from 'vitest';
import { GitHubReader } from '../src/context/github.js';
import { LinearDigest, selectIssues } from '../src/context/linear.js';
import { parseIndex, parseNodes, rank } from '../src/context/og.js';
import { loadSpecbase, routeIndex, selectNodes } from '../src/context/specbase.js';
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
});

describe('linear', () => {
  const issue = (identifier: string, title: string) => ({ identifier, title, description: 'd', state: { name: 'Todo' }, parent: null });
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

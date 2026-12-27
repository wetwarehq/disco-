import { describe, expect, it, vi } from 'vitest';
import { RUBRIC_PROMPT } from '../src/tools/rubric-prompt.js';
import {
  RubricRegistry,
  formatRubric,
  parseRubric,
  resolveTarget,
  scoreRubric,
  type RubricCriterion,
  type RubricDef,
  type RubricTarget,
} from '../src/tools/rubrics.js';

const rubricBody = String.raw`## \[rubrics\]from-core

RETURNS score \[0,1\] { ALIGNMENT #core } \[

[WET-189](https://linear.app/wetwarehq/issue/WET-189/corework)

[WET-190](https://linear.app/wetwarehq/issue/WET-190/coreagents)

[MCHU-126](https://linear.app/wetwarehq/issue/MCHU-126/mchu-126)

[MCHU-89](https://linear.app/wetwarehq/issue/MCHU-89/mchu-89)

[MCHU-91](https://linear.app/wetwarehq/issue/MCHU-91/mchu-91)

[MCHU-124](https://linear.app/wetwarehq/issue/MCHU-124/mchu-124)
\]`;

const criteria: RubricCriterion[] = [
  { id: 'WET-189', title: 'Core alignment', text: 'The target advances core alignment.' },
  { id: 'WET-190', title: 'Shared agency', text: 'The target supports shared agency.' },
];
const rubric = {
  name: 'from-core',
  returns: 'RETURNS score [0,1] { ALIGNMENT #core }',
  criteria,
};
const target: RubricTarget = { kind: 'text', label: 'sample', text: 'A sample target.' };

function commentsResponse(
  comments: { id: string; body: string; createdAt: string }[],
): { id: string; body: string; createdAt: string }[] {
  return comments;
}

describe('parseRubric', () => {
  it('parses the Linear-escaped rubric heading, returns line, and issue links', () => {
    expect(parseRubric(rubricBody)).toEqual({
      name: 'from-core',
      returns: 'RETURNS score [0,1] { ALIGNMENT #core }',
      criteria: ['WET-189', 'WET-190', 'MCHU-126', 'MCHU-89', 'MCHU-91', 'MCHU-124'],
    });
  });

  it('rejects non-rubric headings, missing returns, and rubrics without criteria', () => {
    expect(parseRubric('## Notes\n\nRETURNS score [0,1]\n\n[WET-1](https://linear.app/work/issue/WET-1/x)')).toBeNull();
    expect(parseRubric('## [rubrics]empty\n\nNo returns line\n\n[WET-1](https://linear.app/work/issue/WET-1/x)')).toBeNull();
    expect(parseRubric('## [rubrics]empty\n\nRETURNS score [0,1]')).toBeNull();
  });
});

describe('RubricRegistry', () => {
  it('caches list results within the TTL and lets the earliest duplicate win', async () => {
    let now = 1_000;
    const issueComments = vi.fn(async () =>
      commentsResponse([
        {
          id: 'later',
          body: '## [rubrics]from-core\nRETURNS later [\n[WET-190](https://linear.app/work/issue/WET-190/x)',
          createdAt: '2026-01-02T00:00:00Z',
        },
        {
          id: 'earlier',
          body: '## [rubrics]from-core\nRETURNS earlier [\n[WET-189](https://linear.app/work/issue/WET-189/x)',
          createdAt: '2026-01-01T00:00:00Z',
        },
      ]),
    );
    const registry = new RubricRegistry({
      linear: { issueComments, issue: vi.fn() },
      issue: 'WET-198',
      ttlMs: 100,
      now: () => now,
    });

    expect(await registry.list()).toEqual([
      { name: 'from-core', returns: 'RETURNS earlier', criteria: ['WET-189'] },
    ]);
    await registry.list();
    expect(issueComments).toHaveBeenCalledOnce();
    now += 101;
    await registry.list();
    expect(issueComments).toHaveBeenCalledTimes(2);
  });

  it('serves stale rubric definitions when a refresh fails', async () => {
    let now = 0;
    const issueComments = vi.fn()
      .mockResolvedValueOnce([
        {
          id: 'first',
          body: '## [rubrics]from-core\nRETURNS old [\n[WET-189](https://linear.app/work/issue/WET-189/x)',
          createdAt: '2026-01-01T00:00:00Z',
        },
      ])
      .mockRejectedValueOnce(new Error('Linear unavailable'));
    const registry = new RubricRegistry({
      linear: { issueComments, issue: vi.fn() },
      issue: 'WET-198',
      ttlMs: 10,
      now: () => now,
    });

    const initial = await registry.list();
    now = 11;
    await expect(registry.list()).resolves.toEqual(initial);
    expect(issueComments).toHaveBeenCalledTimes(2);
  });

  it('loads criteria in parallel and caches issue details for the same TTL', async () => {
    let now = 0;
    const issue = vi.fn(async (id: string) => ({ identifier: id, title: `Title ${id}`, description: `Text ${id}` }));
    const issueComments = vi.fn(async () => [
      { id: 'rubric', body: rubricBody, createdAt: '2026-01-01T00:00:00Z' },
    ]);
    const registry = new RubricRegistry({
      linear: { issueComments, issue },
      issue: 'WET-198',
      ttlMs: 100,
      now: () => now,
    });

    const loaded = await registry.get('from-core');
    expect(loaded?.criteria).toEqual([
      { id: 'WET-189', title: 'Title WET-189', text: 'Text WET-189' },
      { id: 'WET-190', title: 'Title WET-190', text: 'Text WET-190' },
      { id: 'MCHU-126', title: 'Title MCHU-126', text: 'Text MCHU-126' },
      { id: 'MCHU-89', title: 'Title MCHU-89', text: 'Text MCHU-89' },
      { id: 'MCHU-91', title: 'Title MCHU-91', text: 'Text MCHU-91' },
      { id: 'MCHU-124', title: 'Title MCHU-124', text: 'Text MCHU-124' },
    ]);
    expect(issue).toHaveBeenCalledTimes(6);
    await registry.get('from-core');
    expect(issue).toHaveBeenCalledTimes(6);
    now = 101;
    await registry.get('from-core');
    expect(issue).toHaveBeenCalledTimes(12);
  });
});

describe('resolveTarget', () => {
  it('resolves Linear issues and keeps ordinary input as text', async () => {
    const linear = {
      issue: vi.fn(async () => ({
        identifier: 'WET-189',
        title: 'Core work',
        description: 'Issue description.',
      })),
    };
    await expect(resolveTarget(' wet-189 ', { linear })).resolves.toEqual({
      kind: 'issue',
      label: 'WET-189: Core work',
      text: '# WET-189 Core work\n\nIssue description.',
    });
    expect(linear.issue).toHaveBeenCalledWith('WET-189');

    await expect(resolveTarget('  a free-form thought  ')).resolves.toEqual({
      kind: 'text',
      label: 'a free-form thought',
      text: 'a free-form thought',
    });
    await expect(resolveTarget('  ')).rejects.toThrow('empty target');
  });

  it('falls back to text when an issue-like target cannot be resolved', async () => {
    const throwing = { issue: vi.fn(async () => Promise.reject(new Error('Linear unavailable'))) };
    const empty = { issue: vi.fn(async () => null) };
    const expected = { kind: 'text', label: 'GPT-4', text: 'GPT-4' };

    await expect(resolveTarget('GPT-4')).resolves.toEqual(expected);
    await expect(resolveTarget('GPT-4', { linear: throwing as never })).resolves.toEqual(expected);
    await expect(resolveTarget('GPT-4', { linear: empty as never })).resolves.toEqual(expected);
  });

  it('parses ordinary URL targets as pages and carries context through scoring', async () => {
    const parsed = {
      url: 'https://example.com/page',
      title: 'Page title',
      pages: [{ url: 'https://example.com/page', title: 'Page title', markdown: 'Body' }],
      markdown: '# Page title\n\nBody',
      truncated: false,
    };
    const target = await resolveTarget('Please read https://example.com/page.', {
      parse: async () => parsed,
    });

    expect(target).toMatchObject({
      kind: 'page',
      label: 'Page title',
      text: '# Page title\n\nBody',
      context: {
        url: parsed.url,
        title: parsed.title,
        pages: 1,
        markdown: parsed.markdown,
        fileName: 'context-example.com-page-title.md',
      },
    });
  });

  it.each([
    '/files',
    '/commits',
    '/checks',
    '/files/abc/def',
    '/commits/0123456789abcdef',
    '/checks?check_run_id=42#annotations',
    '?tab=files#diff',
  ])('treats PR URL suffix %s as the same pull request', async (suffix) => {
    const calls: string[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push(String(input));
      return new Headers(init?.headers).get('accept') === 'application/vnd.github.diff'
        ? new Response('diff')
        : Response.json({ title: 'A pull request', body: 'Details' });
    }) as typeof fetch;

    const result = await resolveTarget(`https://github.com/org/repo/pull/27${suffix}`, { fetchFn });

    expect(result.kind).toBe('pr');
    expect(result.label).toBe('org/repo#27');
    expect(result.text).toContain('diff');
    expect(result.github).toEqual({ owner: 'org', name: 'repo', pr: 27 });
    expect(calls).toEqual([
      'https://api.github.com/repos/org/repo/pulls/27',
      'https://api.github.com/repos/org/repo/pulls/27',
    ]);
  });

  it('fetches GitHub pull request details and capped diff with optional authorization', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Headers(init?.headers).get('accept') === 'application/vnd.github.diff'
        ? new Response('D'.repeat(17_000))
        : Response.json({ title: 'A pull request', body: 'B'.repeat(30_000) });
    }) as typeof fetch;

    const resolved = await resolveTarget('https://github.com/org/repo/pull/27', {
      githubToken: 'github-test',
      fetchFn,
    });

    expect(resolved.kind).toBe('pr');
    expect(resolved.label).toBe('org/repo#27');
    expect(resolved.text).toContain('# A pull request\n\n');
    expect(resolved.text.match(/B/g)?.length).toBe(6_000);
    expect(resolved.text.match(/D/g)?.length).toBe(16_000);
    expect(resolved.text).toContain('[truncated: showing 6000 of 30000 characters; later changes are not included]');
    expect(resolved.text).toContain('[truncated: showing 16000 of 17000 characters; later changes are not included]');
    expect(calls.map((call) => call.url)).toEqual([
      'https://api.github.com/repos/org/repo/pulls/27',
      'https://api.github.com/repos/org/repo/pulls/27',
    ]);
    for (const call of calls) {
      expect(new Headers(call.init?.headers).get('authorization')).toBe('Bearer github-test');
      expect(new Headers(call.init?.headers).get('user-agent')).toBe('disco');
      expect(call.init?.signal).toBeDefined();
    }
  });

  it('marks truncation of the total target text', async () => {
    const target = 'x'.repeat(30_000);
    const resolved = await resolveTarget(target);

    expect(resolved.text.startsWith('x'.repeat(24_000))).toBe(true);
    expect(resolved.text).toContain('[truncated: showing 24000 of 30000 characters; later changes are not included]');
  });

  it('fetches repository README content without sending an unset token', async () => {
    let call: { url: string; init?: RequestInit } | undefined;
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      call = { url: String(input), init };
      return new Response('# Repository README');
    }) as typeof fetch;
    await expect(resolveTarget('https://github.com/org/repo/', { fetchFn })).resolves.toEqual({
      kind: 'repo',
      label: 'org/repo',
      text: '# Repository README',
      github: { owner: 'org', name: 'repo' },
    });
    expect(call?.url).toBe('https://api.github.com/repos/org/repo/readme');
    expect(new Headers(call?.init?.headers).get('accept')).toBe('application/vnd.github.raw');
    expect(new Headers(call?.init?.headers).get('user-agent')).toBe('disco');
    expect(new Headers(call?.init?.headers).has('authorization')).toBe(false);
  });

  it('rejects a missing README unless the caller allows it', async () => {
    const fetchFn = (async () => new Response('not found', { status: 404 })) as typeof fetch;

    await expect(resolveTarget('https://github.com/org/repo/', { fetchFn })).rejects.toThrow('GitHub 404');
    await expect(
      resolveTarget('https://github.com/org/repo/', { fetchFn, allowMissingReadme: true }),
    ).resolves.toEqual({
      kind: 'repo',
      label: 'org/repo',
      text: '(no README)',
      github: { owner: 'org', name: 'repo' },
    });
  });

  it('still rejects non-404 GitHub README errors', async () => {
    const fetchFn = (async () => new Response('unavailable', { status: 500 })) as typeof fetch;

    await expect(resolveTarget('https://github.com/org/repo/', { fetchFn })).rejects.toThrow('GitHub 500');
  });
});

function router(content: string, calls: RequestInit[] = []): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    if (init) calls.push(init);
    return Response.json({ choices: [{ message: { content } }] });
  }) as typeof fetch;
}

function response(scores: unknown[]): string {
  return JSON.stringify({ scores });
}

describe('scoreRubric', () => {
  it('validates citations, rounds scores, computes the mean and weakest criterion', async () => {
    const calls: RequestInit[] = [];
    const fetchFn = router(
      response([
        { id: 'WET-189', score: 0.501, reason: '  Advances the position.  ', cites: 'ADVANCES core alignment.' },
        { id: 'WET-190', score: 0.74, reason: 'Partially supports it.', cites: 'invented text' },
      ]),
      calls,
    );
    const result = await scoreRubric(rubric, target, {
      apiKey: 'openrouter-key',
      model: 'openrouter/planning-model',
      fetchFn,
    });

    expect(result.overall).toBe(0.62);
    expect(result.weakest.id).toBe('WET-189');
    expect(result.scores).toEqual([
      { id: 'WET-189', title: 'Core alignment', score: 0.5, reason: 'Advances the position.', cites: 'ADVANCES core alignment.' },
      { id: 'WET-190', title: 'Shared agency', score: 0.74, reason: 'Partially supports it.' },
    ]);
    const request = JSON.parse(String(calls[0]?.body)) as {
      model: string;
      messages: { role: string; content: string }[];
      temperature: number;
      plugins?: unknown[];
    };
    expect(request.model).toBe('planning-model');
    expect(request.messages[0]).toEqual({ role: 'system', content: RUBRIC_PROMPT });
    expect(request.messages[1]!.content).toContain('RUBRIC: from-core\nRETURNS score [0,1] { ALIGNMENT #core }');
    expect(request.messages[1]!.content).toContain('### WET-189 Core alignment\nThe target advances core alignment.');
    expect(request.messages[1]!.content).toContain('TARGET (text: sample):\nA sample target.');
    expect(request.temperature).toBe(0);
    expect(request.plugins).toBeUndefined();
  });

  it('strips code fences and clamps criterion scores', async () => {
    const fetchFn = router(`prose before
\`\`\`json
${response([
  { id: 'WET-189', score: 5, reason: 'high', cites: 'The target advances core alignment.' },
  { id: 'WET-190', score: -4, reason: 'low', cites: 'The target supports shared agency.' },
])}
\`\`\`
after`);
    const result = await scoreRubric(rubric, target, { apiKey: 'key', model: 'model', fetchFn });
    expect(result.scores.map((score) => score.score)).toEqual([1, 0]);
    expect(result.overall).toBe(0.5);
    expect(result.scores.map((score) => score.cites)).toEqual([
      'The target advances core alignment.',
      'The target supports shared agency.',
    ]);
  });

  it('rejects missing or extra criterion IDs and non-number scores', async () => {
    const badResponses = [
      response([{ id: 'WET-189', score: 0.5, reason: 'ok' }]),
      response([
        { id: 'WET-189', score: 0.5, reason: 'ok' },
        { id: 'WET-999', score: 0.5, reason: 'extra' },
      ]),
      response([
        { id: 'WET-189', score: '0.5', reason: 'bad' },
        { id: 'WET-190', score: 0.5, reason: 'ok' },
      ]),
    ];
    for (const output of badResponses) {
      await expect(
        scoreRubric(rubric, target, { apiKey: 'key', model: 'model', fetchFn: router(output) }),
      ).rejects.toThrow();
    }
  });

  it('formats the score with Markdown', () => {
    const sample = {
      name: 'from-core',
      returns: 'RETURNS score [0,1] { ALIGNMENT #core }',
      target: { kind: 'pr' as const, label: 'org/repo#27' },
      overall: 0.62,
      scores: [
        { id: 'WET-189', title: 'Core alignment', score: 0.5, reason: 'Advances the position.', cites: 'core alignment' },
        { id: 'WET-190', title: 'Shared agency', score: 0.74, reason: 'Not addressed: no evidence.' },
      ],
      weakest: { id: 'WET-189', title: 'Core alignment', score: 0.5, reason: 'Advances the position.', cites: 'core alignment' },
    };
    expect(formatRubric(sample)).toBe(
      '### :from-core — 0.62\n**Target:** org/repo#27\n- **WET-189 Core alignment** — 0.50: Advances the position. (“core alignment”)\n- **WET-190 Shared agency** — 0.74: Not addressed: no evidence.\n**Weakest:** WET-189 Core alignment (0.50)\n-# RETURNS score [0,1] { ALIGNMENT #core }',
    );
  });
});

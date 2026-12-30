import { describe, expect, it, vi } from 'vitest';
import {
  MAX_GITHUB_DIRECTIVES,
  executeGitHubDirectives,
  formatGitHubTurnContext,
  parseGitHubDirectives,
} from '../src/tools/github-directives.js';
import {
  GitHubApiError,
  GitHubClient,
  normalizeGitHubPath,
  normalizeGitHubRef,
  normalizeGitHubRepo,
  resolveGitHubNumber,
} from '../src/tools/github.js';

function fakeClient(overrides: Record<string, unknown> = {}): GitHubClient {
  return {
    getRepo: vi.fn(async (repo: string) => ({
      fullName: repo,
      description: 'Discord bot fleet',
      defaultBranch: 'main',
      private: true,
      openIssues: 3,
      stars: 10,
      url: `https://github.com/${repo}`,
    })),
    listRepos: vi.fn(async () => [
      {
        fullName: 'wetwarehq/disco-',
        description: 'fleet',
        defaultBranch: 'main',
        private: true,
        openIssues: 3,
        stars: 10,
        url: 'https://github.com/wetwarehq/disco-',
      },
    ]),
    readFile: vi.fn(async (repo: string, path: string) => ({
      type: 'file' as const,
      path,
      sha: 'abc1234',
      size: 11,
      content: 'hello world',
      truncated: false,
      url: `https://github.com/${repo}/blob/main/${path}`,
    })),
    writeFile: vi.fn(async (repo: string, path: string) => ({
      path,
      sha: 'def5678',
      commitSha: '1234567890abcdef',
      url: `https://github.com/${repo}/blob/main/${path}`,
    })),
    deleteFile: vi.fn(async (repo: string, path: string) => ({
      path,
      commitSha: 'fedcba0987654321',
      url: `https://github.com/${repo}/commit/fedcba0`,
    })),
    listBranches: vi.fn(async () => [{ name: 'main', sha: '1234567', protected: true }]),
    createBranch: vi.fn(async (repo: string, branch: string) => ({
      branch,
      sha: '1234567890abcdef',
      url: `https://github.com/${repo}/tree/${branch}`,
    })),
    listCommits: vi.fn(async (repo: string) => [
      {
        sha: '1234567',
        message: 'feat: init',
        author: 'wetwarehq',
        url: `https://github.com/${repo}/commit/1234567`,
      },
    ]),
    listIssues: vi.fn(async (repo: string) => [
      {
        number: 1,
        title: 'First issue',
        state: 'open',
        author: 'wetwarehq',
        labels: [],
        assignees: [],
        body: '',
        comments: 0,
        url: `https://github.com/${repo}/issues/1`,
      },
    ]),
    getIssue: vi.fn(async (repo: string, number: number) => ({
      issue: {
        number,
        title: 'Bug report',
        state: 'open',
        author: 'wetwarehq',
        labels: ['bug'],
        assignees: [],
        body: 'Something broke',
        comments: 1,
        url: `https://github.com/${repo}/issues/${number}`,
      },
      comments: [
        {
          id: 10,
          author: 'alice',
          body: 'Confirmed',
          url: `https://github.com/${repo}/issues/${number}#issuecomment-10`,
        },
      ],
    })),
    createIssue: vi.fn(async (repo: string, input: { title: string }) => ({
      number: 42,
      title: input.title,
      state: 'open',
      author: 'wetwarehq',
      labels: [],
      assignees: [],
      body: '',
      comments: 0,
      url: `https://github.com/${repo}/issues/42`,
    })),
    updateIssue: vi.fn(async (repo: string, number: number, changes: { state?: string; title?: string }) => ({
      number,
      title: changes.title ?? 'Bug report',
      state: changes.state ?? 'closed',
      author: 'wetwarehq',
      labels: [],
      assignees: [],
      body: '',
      comments: 0,
      url: `https://github.com/${repo}/issues/${number}`,
    })),
    comment: vi.fn(async (repo: string, number: number) => ({
      id: 99,
      author: 'wetwarehq',
      body: 'LGTM',
      url: `https://github.com/${repo}/issues/${number}#issuecomment-99`,
    })),
    listPrs: vi.fn(async (repo: string) => [
      {
        number: 106,
        title: 'feat(x): read-write',
        state: 'open',
        draft: false,
        merged: false,
        author: 'wetwarehq',
        head: 'feat-x',
        base: 'main',
        body: '',
        url: `https://github.com/${repo}/pull/106`,
      },
    ]),
    getPr: vi.fn(async (repo: string, number: number) => ({
      number,
      title: 'feat(x): read-write',
      state: 'open',
      draft: false,
      merged: false,
      author: 'wetwarehq',
      head: 'feat-x',
      base: 'main',
      body: 'Details',
      additions: 100,
      deletions: 5,
      changedFiles: 4,
      url: `https://github.com/${repo}/pull/${number}`,
    })),
    createPr: vi.fn(async (repo: string, input: { title: string; head: string; base?: string }) => ({
      number: 108,
      title: input.title,
      state: 'open',
      draft: false,
      merged: false,
      author: 'wetwarehq',
      head: input.head,
      base: input.base ?? 'main',
      body: '',
      url: `https://github.com/${repo}/pull/108`,
    })),
    updatePr: vi.fn(async (repo: string, number: number, changes: { state?: string; title?: string }) => ({
      number,
      title: changes.title ?? 'PR title',
      state: changes.state ?? 'closed',
      draft: false,
      merged: false,
      author: 'wetwarehq',
      head: 'feat',
      base: 'main',
      body: '',
      url: `https://github.com/${repo}/pull/${number}`,
    })),
    reviewPr: vi.fn(async (repo: string, number: number, input: { event: string }) => ({
      id: 77,
      state: input.event === 'APPROVE' ? 'APPROVED' : input.event,
      url: `https://github.com/${repo}/pull/${number}#pullrequestreview-77`,
    })),
    mergePr: vi.fn(async () => ({
      merged: true,
      sha: 'abcdef1234567890',
      message: 'Pull Request successfully merged',
    })),
    search: vi.fn(async () => [
      {
        title: 'wetwarehq/disco-#106 feat(x)',
        url: 'https://github.com/wetwarehq/disco-/pull/106',
        subtitle: 'closed',
      },
    ]),
    ...overrides,
  } as unknown as GitHubClient;
}

describe('github helpers', () => {
  it('normalizes repos from owner/name and github.com URLs and rejects invalid values', () => {
    expect(normalizeGitHubRepo('wetwarehq/disco-')).toBe('wetwarehq/disco-');
    expect(normalizeGitHubRepo('https://github.com/wetwarehq/disco-.git')).toBe('wetwarehq/disco-');
    expect(normalizeGitHubRepo('https://github.com/wetwareorg/helix/pull/42')).toBe('wetwareorg/helix');
    expect(normalizeGitHubRepo('https://evil.com/wetwarehq/disco-')).toBeNull();
    expect(normalizeGitHubRepo('../escape/repo')).toBeNull();
    expect(normalizeGitHubRepo('only-one-part')).toBeNull();
  });

  it('validates paths, refs, and issue/PR numbers', () => {
    expect(normalizeGitHubPath('/src/index.ts/')).toBe('src/index.ts');
    expect(normalizeGitHubPath('notes.txt ')).toBe('notes.txt ');
    expect(normalizeGitHubPath('')).toBe('');
    expect(normalizeGitHubPath('../etc/passwd')).toBeNull();
    expect(normalizeGitHubRef('refs/heads/feat/github-rw')).toBe('feat/github-rw');
    expect(normalizeGitHubRef('bad..ref')).toBeNull();
    expect(resolveGitHubNumber(42)).toBe(42);
    expect(resolveGitHubNumber('#106')).toBe(106);
    expect(resolveGitHubNumber('https://github.com/wetwarehq/disco-/pull/107')).toBe(107);
    expect(resolveGitHubNumber('https://github.com/wetwarehq/disco-/issues/12')).toBe(12);
    expect(resolveGitHubNumber('not-a-number')).toBeNull();
  });
});

describe('formatGitHubTurnContext', () => {
  it('describes full read-write GitHub directives and lists configured repos', () => {
    const ctx = formatGitHubTurnContext(['wetwarehq/disco-', 'wetwareorg/helix']);
    expect(ctx).toContain('# GitHub (full read-write)');
    expect(ctx).toContain('```github');
    expect(ctx).toContain('wetwarehq/disco-, wetwareorg/helix');
    expect(ctx).toContain('never say you do not have GitHub read or write access');
    expect(ctx).toContain('draft PRs must be marked ready before `merge-pr`');
    expect(ctx).toContain('atomic unified diff in a JSON string');
    expect(ctx).toContain('"offset":1,"limit":250');
  });
});

describe('parseGitHubDirectives', () => {
  it('returns text untouched when no github block is present', () => {
    const input = 'Regular Discord message.';
    expect(parseGitHubDirectives(input)).toEqual({ visible: input, directives: [], malformed: 0 });
  });

  it('parses fenced github JSON blocks, strips them, and ignores blocks inside outer fences', () => {
    const reply = [
      'Working on it.',
      '',
      '````markdown',
      '```github',
      '{"op":"create-issue","repo":"wetwarehq/disco-","title":"ignored example"}',
      '```',
      '````',
      '',
      '```github',
      JSON.stringify({
        ops: [
          { op: 'create-issue', repo: 'wetwarehq/disco-', title: 'Enable RW', body: 'Details' },
          { op: 'comment', url: 'https://github.com/wetwarehq/disco-/pull/106', body: 'Ship it' },
          { op: 'review-pr', repo: 'wetwarehq/disco-', number: 106, event: 'APPROVE' },
          { op: 'merge-pr', repo: 'wetwarehq/disco-', number: 106, method: 'squash' },
          { op: 'search', kind: 'code', query: 'formatXTurnContext repo:wetwarehq/disco-' },
        ],
      }),
      '```',
    ].join('\n');

    const parsed = parseGitHubDirectives(reply);
    expect(parsed.malformed).toBe(0);
    expect(parsed.visible).toContain('Working on it.');
    expect(parsed.visible).toContain('ignored example');
    expect(parsed.directives).toEqual([
      { op: 'create-issue', repo: 'wetwarehq/disco-', title: 'Enable RW', body: 'Details' },
      { op: 'comment', repo: 'wetwarehq/disco-', number: 106, body: 'Ship it' },
      { op: 'review-pr', repo: 'wetwarehq/disco-', number: 106, event: 'APPROVE' },
      { op: 'merge-pr', repo: 'wetwarehq/disco-', number: 106, method: 'squash' },
      { op: 'search', kind: 'code', query: 'formatXTurnContext repo:wetwarehq/disco-' },
    ]);
  });

  it('caps at MAX_GITHUB_DIRECTIVES and counts malformed items', () => {
    const items = Array.from({ length: MAX_GITHUB_DIRECTIVES + 2 }, (_, idx) => ({
      op: 'create-issue',
      repo: 'wetwarehq/disco-',
      title: `Issue ${idx}`,
    }));
    const parsed = parseGitHubDirectives(
      `Done\n\n\`\`\`github\n${JSON.stringify(items)}\n\`\`\`\n\n\`\`\`github\nnot-json\n\`\`\``,
    );
    expect(parsed.directives).toHaveLength(MAX_GITHUB_DIRECTIVES);
    expect(parsed.malformed).toBe(1);
  });

  it('requires a body for REQUEST_CHANGES and COMMENT reviews', () => {
    const parsed = parseGitHubDirectives(
      '```github\n{"op":"review-pr","repo":"wetwarehq/disco-","number":106,"event":"REQUEST_CHANGES"}\n```',
    );
    expect(parsed.directives).toEqual([]);
    expect(parsed.malformed).toBe(1);
  });

  it('parses mark-ready and apply-patch operations and aliases without trimming patches', () => {
    const patch = '\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new\n';
    const parsed = parseGitHubDirectives([
      '```github',
      JSON.stringify([
        { op: 'mark-ready', repo: 'wetwarehq/disco-', number: 12 },
        { op: 'ready', repo: 'wetwarehq/disco-', number: 13 },
        { op: 'ready-for-review', repo: 'wetwarehq/disco-', number: 14 },
        { op: 'apply-patch', repo: 'wetwarehq/disco-', ref: 'feature', patch, message: 'Patch' },
        { op: 'patch', repo: 'wetwarehq/disco-', branch: 'fix', patch, message: 'Patch alias' },
      ]),
      '```',
    ].join('\n'));
    expect(parsed.directives).toEqual([
      { op: 'mark-ready', repo: 'wetwarehq/disco-', number: 12 },
      { op: 'mark-ready', repo: 'wetwarehq/disco-', number: 13 },
      { op: 'mark-ready', repo: 'wetwarehq/disco-', number: 14 },
      { op: 'apply-patch', repo: 'wetwarehq/disco-', ref: 'feature', patch, message: 'Patch' },
      { op: 'apply-patch', repo: 'wetwarehq/disco-', ref: 'fix', patch, message: 'Patch alias' },
    ]);
  });

  it('validates read-file offset and limit and supplies defaults', () => {
    const parseRead = (fields: Record<string, unknown>) =>
      parseGitHubDirectives(
        `\`\`\`github\n${JSON.stringify({ op: 'read-file', repo: 'owner/repo', path: 'file.ts', ...fields })}\n\`\`\``,
      );

    expect(parseRead({ offset: 4, limit: 500 }).directives).toEqual([
      { op: 'read-file', repo: 'owner/repo', path: 'file.ts', offset: 4, limit: 500 },
    ]);
    expect(parseRead({}).directives).toEqual([
      { op: 'read-file', repo: 'owner/repo', path: 'file.ts', offset: 1, limit: 250 },
    ]);
    for (const fields of [{ offset: 0 }, { offset: 1.5 }, { limit: 0 }, { limit: 501 }]) {
      const parsed = parseRead(fields);
      expect(parsed.directives).toEqual([]);
      expect(parsed.malformed).toBe(1);
    }
  });
});

describe('GitHubClient markReady', () => {
  it('marks a draft ready using GraphQL and returns a refreshed PR', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new GitHubClient('token', async (input, init) => {
      calls.push({ url: String(input), init });
      const url = String(input);
      if (url.endsWith('/pulls/42')) {
        return Response.json({ number: 42, draft: calls.length === 1, node_id: 'PR_node' });
      }
      return Response.json({ data: { markPullRequestReadyForReview: { pullRequest: { number: 42, isDraft: false } } } });
    });
    const result = await client.markReady('owner/repo', 42);
    expect(result.draft).toBe(false);
    expect(calls[1]?.url).toBe('https://api.github.com/graphql');
    expect(JSON.parse(String(calls[1]?.init?.body))).toMatchObject({ variables: { id: 'PR_node' } });
    expect(calls).toHaveLength(3);
  });

  it('does not call GraphQL for a non-draft PR', async () => {
    const calls: string[] = [];
    const client = new GitHubClient('token', async (input) => {
      calls.push(String(input));
      return Response.json({ number: 42, draft: false, node_id: 'PR_node', title: '', state: 'open' });
    });
    const result = await client.markReady('owner/repo', 42);
    expect(result.draft).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls.every((url) => !url.endsWith('/graphql'))).toBe(true);
  });

  it('throws GitHubApiError for GraphQL errors in a successful response', async () => {
    const client = new GitHubClient('token', async (input) =>
      String(input).endsWith('/pulls/42')
        ? Response.json({ number: 42, draft: true, node_id: 'PR_node' })
        : Response.json({ errors: [{ message: 'not allowed' }, { message: 'try later' }] }),
    );
    await expect(client.markReady('owner/repo', 42)).rejects.toMatchObject({
      name: 'GitHubApiError',
      status: 422,
      message: 'not allowed; try later',
    });
  });
});

describe('GitHubClient applyPatch', () => {
  const patch = [
    '--- a/file.txt',
    '+++ b/file.txt',
    '@@ -1 +1 @@',
    '-old',
    '+updated',
    '--- a/gone.txt',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-gone',
    '--- /dev/null',
    '+++ b/new.txt',
    '@@ -0,0 +1 @@',
    '+new',
  ].join('\n');

  it('builds blobs, a base tree, commit and non-forced ref update in order', async () => {
    const calls: { url: string; method: string; body?: Record<string, unknown> }[] = [];
    const client = new GitHubClient('token', async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      calls.push({ url, method, body });
      if (url.includes('/git/ref/heads/feature')) return Response.json({ object: { sha: 'headsha' } });
      if (url.includes('/git/commits/headsha')) return Response.json({ tree: { sha: 'basetree' } });
      if (url.includes('/git/trees/basetree')) {
        return Response.json({
          tree: [
            { path: 'file.txt', mode: '100755', type: 'blob' },
            { path: 'gone.txt', mode: '100644', type: 'blob' },
          ],
        });
      }
      if (url.includes('/contents/file.txt')) return new Response('old\n');
      if (url.includes('/contents/gone.txt')) return new Response('gone');
      if (url.endsWith('/git/blobs')) return Response.json({ sha: `blob${calls.length}` });
      if (url.endsWith('/git/trees')) return Response.json({ sha: 'newtree' });
      if (url.endsWith('/git/commits')) return Response.json({ sha: 'newcommit', html_url: 'https://github.com/o/r/commit/newcommit' });
      if (url.endsWith('/git/refs/heads/feature')) return Response.json({ ref: 'refs/heads/feature' });
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    const result = await client.applyPatch('owner/repo', 'feature', patch, 'Apply patch');
    expect(result.files).toEqual([
      { path: 'file.txt', kind: 'modify' },
      { path: 'gone.txt', kind: 'delete' },
      { path: 'new.txt', kind: 'add' },
    ]);
    const rawRequest = calls.find((call) => call.url.includes('/contents/file.txt'));
    expect(new URL(rawRequest!.url).searchParams.get('ref')).toBe('headsha');
    const treeWrite = calls.find((call) => call.method === 'POST' && call.url.endsWith('/git/trees'))!;
    expect(treeWrite.body).toMatchObject({ base_tree: 'basetree' });
    expect(treeWrite.body?.tree).toContainEqual({ path: 'gone.txt', mode: '100644', type: 'blob', sha: null });
    expect(treeWrite.body?.tree).toContainEqual({ path: 'file.txt', mode: '100755', type: 'blob', sha: expect.any(String) });
    const commit = calls.find((call) => call.method === 'POST' && call.url.endsWith('/git/commits'))!;
    expect(commit.body).toMatchObject({ parents: ['headsha'], tree: 'newtree', message: 'Apply patch' });
    expect(calls.at(-1)).toMatchObject({
      method: 'PATCH',
      body: { sha: 'newcommit', force: false },
    });
    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      'GET /repos/owner/repo/git/ref/heads/feature',
      'GET /repos/owner/repo/git/commits/headsha',
      'GET /repos/owner/repo/git/trees/basetree',
      'GET /repos/owner/repo/contents/file.txt',
      'GET /repos/owner/repo/git/trees/basetree',
      'GET /repos/owner/repo/contents/gone.txt',
      'GET /repos/owner/repo/git/trees/basetree',
      'POST /repos/owner/repo/git/blobs',
      'POST /repos/owner/repo/git/blobs',
      'POST /repos/owner/repo/git/trees',
      'POST /repos/owner/repo/git/commits',
      'PATCH /repos/owner/repo/git/refs/heads/feature',
    ]);
  });

  it('does not make write calls when a hunk fails', async () => {
    const calls: { url: string; method: string }[] = [];
    const client = new GitHubClient('token', async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url.includes('/git/ref/heads/feature')) return Response.json({ object: { sha: 'headsha' } });
      if (url.includes('/git/commits/headsha')) return Response.json({ tree: { sha: 'basetree' } });
      if (url.includes('/git/trees/basetree')) return Response.json({ tree: [{ path: 'file.txt', mode: '100644', type: 'blob' }] });
      if (url.includes('/contents/file.txt')) return new Response('different\n');
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    await expect(
      client.applyPatch(
        'owner/repo',
        'feature',
        '--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new',
        'Fail',
      ),
    ).rejects.toMatchObject({ status: 422 });
    expect(calls.some((call) => call.method === 'POST' || call.method === 'PATCH')).toBe(false);
  });

  it('rejects traversal paths and symlinks', async () => {
    const client = new GitHubClient('token', async (input) => {
      const url = String(input);
      if (url.includes('/git/ref/heads/feature')) return Response.json({ object: { sha: 'headsha' } });
      if (url.includes('/git/commits/headsha')) return Response.json({ tree: { sha: 'basetree' } });
      return Response.json({ tree: [{ path: 'link', mode: '120000', type: 'blob' }] });
    });
    await expect(client.applyPatch('owner/repo', 'feature', '--- a/../x\n+++ b/../x\n@@ -1 +1 @@\n-a\n+b', 'Patch')).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      client.applyPatch('owner/repo', 'feature', '--- a/link\n+++ b/link\n@@ -1 +1 @@\n-a\n+b', 'Patch'),
    ).rejects.toMatchObject({ status: 422, message: 'symlinks are not supported: link' });
  });

  it('commits executable file mode metadata and rejects symlink mode metadata', async () => {
    const calls: { method: string; url: string; body?: Record<string, unknown> }[] = [];
    const client = new GitHubClient('token', async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      calls.push({ method, url, body });
      if (url.includes('/git/ref/heads/feature')) return Response.json({ object: { sha: 'headsha' } });
      if (url.includes('/git/commits/headsha')) return Response.json({ tree: { sha: 'basetree' } });
      if (url.includes('/git/trees/basetree')) return Response.json({ tree: [] });
      if (url.endsWith('/git/blobs')) return Response.json({ sha: 'newblob' });
      if (url.endsWith('/git/trees')) return Response.json({ sha: 'newtree' });
      if (url.endsWith('/git/commits')) return Response.json({ sha: 'newcommit', html_url: 'https://github.com/o/r/commit/newcommit' });
      if (url.endsWith('/git/refs/heads/feature')) return Response.json({ ref: 'refs/heads/feature' });
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    await client.applyPatch(
      'owner/repo',
      'feature',
      'diff --git a/run.sh b/run.sh\nnew file mode 100755\n--- /dev/null\n+++ b/run.sh\n@@ -0,0 +1 @@\n+echo run',
      'Add executable',
    );
    const treeWrite = calls.find((call) => call.method === 'POST' && call.url.endsWith('/git/trees'))!;
    expect(treeWrite.body?.tree).toContainEqual({
      path: 'run.sh',
      mode: '100755',
      type: 'blob',
      sha: 'newblob',
    });
    await expect(
      client.applyPatch(
        'owner/repo',
        'feature',
        'diff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+target',
        'Add symlink',
      ),
    ).rejects.toMatchObject({ status: 422, message: 'unsupported file mode' });
  });

  it('preserves a UTF-8 BOM when applying a patch', async () => {
    const calls: { method: string; url: string; body?: Record<string, unknown> }[] = [];
    const client = new GitHubClient('token', async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      calls.push({ method, url, body });
      if (url.includes('/git/ref/heads/feature')) return Response.json({ object: { sha: 'headsha' } });
      if (url.includes('/git/commits/headsha')) return Response.json({ tree: { sha: 'basetree' } });
      if (url.includes('/git/trees/basetree')) return Response.json({ tree: [{ path: 'file.txt', mode: '100644', type: 'blob' }] });
      if (url.includes('/contents/file.txt')) return new Response('\uFEFFa\nb\n');
      if (url.endsWith('/git/blobs')) return Response.json({ sha: 'newblob' });
      if (url.endsWith('/git/trees')) return Response.json({ sha: 'newtree' });
      if (url.endsWith('/git/commits')) return Response.json({ sha: 'newcommit', html_url: 'https://github.com/o/r/commit/newcommit' });
      if (url.endsWith('/git/refs/heads/feature')) return Response.json({ ref: 'refs/heads/feature' });
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    await client.applyPatch(
      'owner/repo',
      'feature',
      '--- a/file.txt\n+++ b/file.txt\n@@ -2 +2 @@\n-b\n+B',
      'Edit line two',
    );
    const blobWrite = calls.find((call) => call.method === 'POST' && call.url.endsWith('/git/blobs'))!;
    expect(blobWrite.body?.content).toBe('\uFEFFa\nB\n');
  });
});

describe('executeGitHubDirectives new operations', () => {
  it('formats mark-ready and apply-patch results', async () => {
    const client = fakeClient({
      getPr: vi.fn(async (_repo: string, number: number) => ({
        number,
        draft: true,
        url: `https://github.com/owner/repo/pull/${number}`,
      })),
      markReady: vi.fn(async (_repo: string, number: number) => ({
        number,
        draft: false,
        url: `https://github.com/owner/repo/pull/${number}`,
      })),
      applyPatch: vi.fn(async () => ({
        sha: 'abcdef1234567890',
        url: 'https://github.com/owner/repo/commit/abcdef1234567890',
        files: [
          { path: 'src/file.ts', kind: 'modify' as const },
          { path: 'new.ts', kind: 'add' as const },
          { path: 'old.ts', kind: 'delete' as const },
        ],
      })),
    });
    const outputs = await executeGitHubDirectives(client, [
      { op: 'mark-ready', repo: 'owner/repo', number: 42 },
      { op: 'apply-patch', repo: 'owner/repo', ref: 'feature', patch: 'diff', message: 'Patch' },
    ]);
    expect(outputs).toEqual([
      'Marked PR #42 ready for review: https://github.com/owner/repo/pull/42',
      'Committed abcdef1 to feature (M src/file.ts, A new.ts, D old.ts): https://github.com/owner/repo/commit/abcdef1234567890',
    ]);
  });

  it('reports a non-draft PR as already ready', async () => {
    const client = fakeClient({
      getPr: vi.fn(async (_repo: string, number: number) => ({
        number,
        draft: false,
        url: `https://github.com/owner/repo/pull/${number}`,
      })),
      markReady: vi.fn(async (_repo: string, number: number) => ({
        number,
        draft: false,
        url: `https://github.com/owner/repo/pull/${number}`,
      })),
    });
    await expect(executeGitHubDirectives(client, [{ op: 'mark-ready', repo: 'owner/repo', number: 43 }])).resolves.toEqual([
      'PR #43 is already ready for review: https://github.com/owner/repo/pull/43',
    ]);
  });
});

describe('executeGitHubDirectives', () => {
  it('executes read/write directives and surfaces GitHubApiError', async () => {
    const client = fakeClient({
      mergePr: vi.fn(async () => {
        throw new GitHubApiError(405, 'Pull Request is not mergeable');
      }),
    });

    const outputs = await executeGitHubDirectives(client, [
      { op: 'create-issue', repo: 'wetwarehq/disco-', title: 'Add GitHub RW' },
      { op: 'write-file', repo: 'wetwarehq/disco-', path: 'notes.txt', content: 'hi', message: 'add notes' },
      { op: 'create-branch', repo: 'wetwarehq/disco-', branch: 'feat/test' },
      { op: 'review-pr', repo: 'wetwarehq/disco-', number: 106, event: 'APPROVE' },
      { op: 'merge-pr', repo: 'wetwarehq/disco-', number: 106 },
    ]);

    expect(outputs).toEqual([
      'Created **wetwarehq/disco-#42**: Add GitHub RW (<https://github.com/wetwarehq/disco-/issues/42>)',
      'Committed `notes.txt` on **wetwarehq/disco-** (`1234567`): <https://github.com/wetwarehq/disco-/blob/main/notes.txt>',
      'Created branch `feat/test` on **wetwarehq/disco-** at `1234567`: <https://github.com/wetwarehq/disco-/tree/feat/test>',
      'Submitted review (APPROVED) on **wetwarehq/disco-#106**: <https://github.com/wetwarehq/disco-/pull/106#pullrequestreview-77>',
      'GitHub error: Pull Request is not mergeable',
    ]);
  });

  it('pages read-file output by lines, caps at whole lines, and fences embedded backticks', async () => {
    const read = async (content: string, window: { offset?: number; limit?: number } = {}) => {
      const client = fakeClient({
        readFile: vi.fn(async (_repo: string, path: string) => ({
          type: 'file' as const,
          path,
          content,
          url: 'https://github.com/owner/repo/blob/main/file.ts',
        })),
      });
      return (
        await executeGitHubDirectives(client, [
          { op: 'read-file', repo: 'owner/repo', path: 'file.ts', ...window },
        ])
      )[0]!;
    };

    await expect(read('one\ntwo\nthree\nfour\n')).resolves.toBe(
      '**owner/repo:file.ts** lines 1–4 of 4 (<https://github.com/owner/repo/blob/main/file.ts>)\n```\none\ntwo\nthree\nfour\n```',
    );
    const middle = await read('one\ntwo\nthree\nfour', { offset: 2, limit: 2 });
    expect(middle).toContain('**owner/repo:file.ts** lines 2–3 of 4');
    expect(middle).toContain('two\nthree\n```\n...(more: next offset 4)');
    const last = await read('one\ntwo\nthree\nfour', { offset: 3, limit: 2 });
    expect(last).toContain('**owner/repo:file.ts** lines 3–4 of 4');
    expect(last).not.toContain('...(more:');

    const capped = await read(`${'a'.repeat(11_999)}\nsecond`);
    expect(capped).toContain('**owner/repo:file.ts** lines 1–1 of 2');
    expect(capped).toContain('...(more: next offset 2)');
    expect(capped.split('\n')[2]).toHaveLength(11_999);
    expect(capped).not.toContain('second');

    const minified = await read(`${'m'.repeat(20_000)}\nnext`);
    expect(minified).toContain('lines 1–1 of 2 (line 1 cut at 12,000 chars)');
    expect(minified).toContain('...(more: next offset 2)');
    expect(minified.split('\n')[2]).toHaveLength(12_000);

    await expect(read('one\ntwo', { offset: 5 })).resolves.toBe(
      '**owner/repo:file.ts** offset 5 is past the end (2 lines) (<https://github.com/owner/repo/blob/main/file.ts>)',
    );

    const fenced = await read('text ``` code');
    expect(fenced).toContain('\n````\ntext ``` code\n````');
  });
});

describe('GitHubClient', () => {
  it('writeFile auto-fetches existing sha before PUT and encodes content as base64', async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });
      if (method === 'GET' && url.includes('/contents/README.md')) {
        return new Response(JSON.stringify({ sha: 'oldsha123' }), { status: 200 });
      }
      if (method === 'PUT' && url.includes('/contents/README.md')) {
        return new Response(
          JSON.stringify({
            content: { path: 'README.md', sha: 'newsha456', html_url: 'https://github.com/wetwarehq/disco-/blob/main/README.md' },
            commit: { sha: 'commit789' },
          }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const client = new GitHubClient('ghp_test', fetchMock as unknown as typeof fetch);
    const res = await client.writeFile('wetwarehq/disco-', 'README.md', {
      content: 'hello',
      message: 'docs: update',
      branch: 'main',
    });

    expect(res).toEqual({
      path: 'README.md',
      sha: 'newsha456',
      commitSha: 'commit789',
      url: 'https://github.com/wetwarehq/disco-/blob/main/README.md',
    });
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      message: 'docs: update',
      content: Buffer.from('hello', 'utf8').toString('base64'),
      branch: 'main',
      sha: 'oldsha123',
    });
  });

  it('listIssues filters out pull requests and paginates past PR-heavy pages', async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      const page = Number(url.searchParams.get('page') ?? '1');
      if (page === 1) {
        return new Response(
          JSON.stringify(
            Array.from({ length: 100 }, (_, i) => ({
              number: i + 10,
              title: `PR ${i}`,
              state: 'open',
              user: { login: 'b' },
              labels: [],
              assignees: [],
              pull_request: { url: '...' },
              html_url: `https://github.com/wetwarehq/disco-/pull/${i + 10}`,
            })),
          ),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify([
          {
            number: 1,
            title: 'Real issue',
            state: 'open',
            user: { login: 'a' },
            labels: [],
            assignees: [],
            html_url: 'https://github.com/wetwarehq/disco-/issues/1',
          },
        ]),
        { status: 200 },
      );
    });
    const client = new GitHubClient('ghp_test', fetchMock as unknown as typeof fetch);
    const issues = await client.listIssues('wetwarehq/disco-', { limit: 5 });
    expect(issues).toHaveLength(1);
    expect(issues[0]!.number).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('createBranch resolves default branch SHA and posts git ref', async () => {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://api.github.com/repos/wetwarehq/disco-') {
        return new Response(JSON.stringify({ full_name: 'wetwarehq/disco-', default_branch: 'main' }), { status: 200 });
      }
      if (url === 'https://api.github.com/repos/wetwarehq/disco-/git/ref/heads/main') {
        return new Response(JSON.stringify({ object: { sha: 'abc1234567890' } }), { status: 200 });
      }
      if (url === 'https://api.github.com/repos/wetwarehq/disco-/git/refs' && init?.method === 'POST') {
        expect(JSON.parse(String(init.body))).toEqual({ ref: 'refs/heads/feat/new', sha: 'abc1234567890' });
        return new Response(JSON.stringify({ ref: 'refs/heads/feat/new' }), { status: 201 });
      }
      return new Response('not found', { status: 404 });
    });

    const client = new GitHubClient('ghp_test', fetchMock as unknown as typeof fetch);
    const res = await client.createBranch('wetwarehq/disco-', 'feat/new');
    expect(res).toEqual({
      branch: 'feat/new',
      sha: 'abc1234567890',
      url: 'https://github.com/wetwarehq/disco-/tree/feat%2Fnew',
    });
  });

  it('readFile fetches raw text when GitHub returns encoding=none for large files', async () => {
    const fetchMock = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      const accept = (init?.headers as Record<string, string>)?.accept;
      if (accept === 'application/vnd.github.raw+json') {
        return new Response('large-file-preview-content', { status: 200 });
      }
      return new Response(
        JSON.stringify({
          type: 'file',
          path: 'big.txt',
          sha: 'bigsha',
          size: 2_000_000,
          encoding: 'none',
          content: '',
          html_url: 'https://github.com/wetwarehq/disco-/blob/main/big.txt',
        }),
        { status: 200 },
      );
    });

    const client = new GitHubClient('ghp_test', fetchMock as unknown as typeof fetch);
    const res = await client.readFile('wetwarehq/disco-', 'big.txt');
    expect(res.type).toBe('file');
    expect(res.content).toBe('large-file-preview-content');
    expect(res.truncated).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('readFile returns full decoded content up to the base64 API limit', async () => {
    const content = 'x'.repeat(9_000);
    const fetchMock = vi.fn(async () =>
      Response.json({
        type: 'file',
        path: 'large.txt',
        size: content.length,
        encoding: 'base64',
        content: Buffer.from(content).toString('base64'),
      }),
    );
    const client = new GitHubClient('ghp_test', fetchMock as unknown as typeof fetch);
    const result = await client.readFile('wetwarehq/disco-', 'large.txt');
    expect(result.content).toBe(content);
    expect(result.truncated).toBeUndefined();
  });

  it('getIssue fetches the latest comments page on issues with many comments', async () => {
    const pages: number[] = [];
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/repos/wetwarehq/disco-/issues/42') {
        return new Response(
          JSON.stringify({
            number: 42,
            title: 'Long thread',
            state: 'open',
            comments: 31,
            user: { login: 'wetwarehq' },
            labels: [],
            assignees: [],
            html_url: 'https://github.com/wetwarehq/disco-/issues/42',
          }),
          { status: 200 },
        );
      }
      if (url.pathname === '/repos/wetwarehq/disco-/issues/42/comments') {
        const page = Number(url.searchParams.get('page') ?? '1');
        pages.push(page);
        if (page === 2) {
          return new Response(
            JSON.stringify([{ id: 31, user: { login: 'latest' }, body: 'Newest comment', html_url: 'https://github.com/c/31' }]),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify([{ id: 30, user: { login: 'prev' }, body: 'Previous comment', html_url: 'https://github.com/c/30' }]),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const client = new GitHubClient('ghp_test', fetchMock as unknown as typeof fetch);
    const res = await client.getIssue('wetwarehq/disco-', 42);
    expect(pages).toEqual([2, 1]);
    expect(res.comments.map((c) => c.id)).toEqual([30, 31]);
  });

  it('readFile marks directory listings as truncated when more than 50 entries exist', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify(
          Array.from({ length: 55 }, (_, i) => ({
            name: `file-${i}.ts`,
            path: `src/file-${i}.ts`,
            type: 'file',
          })),
        ),
        { status: 200 },
      ),
    );
    const client = new GitHubClient('ghp_test', fetchMock as unknown as typeof fetch);
    const res = await client.readFile('wetwarehq/disco-', 'src');
    expect(res.type).toBe('dir');
    expect(res.entries).toHaveLength(50);
    expect(res.totalEntries).toBe(55);
    expect(res.truncated).toBe(true);

    const outputs = await executeGitHubDirectives(client, [{ op: 'read-file', repo: 'wetwarehq/disco-', path: 'src' }]);
    expect(outputs[0]).toContain('...(5 more entries)');
  });
});

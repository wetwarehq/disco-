import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { OWNER_REPOS_TTL_MS, OwnerRepos } from '../src/context/owners.js';

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
}

describe('OwnerRepos', () => {
  it('lists each owner with the GitHub API, skips archived repos, and matches ordered whole words', async () => {
    const requests: { url: string; headers: Headers }[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), headers: new Headers(init?.headers) });
      return jsonResponse(
        String(input).includes('/users/wetwarehq/')
          ? [
              { name: 'alpha', archived: false },
              { name: 'second-repo', archived: false },
              { name: 'shared', archived: false },
              { name: 'third_repo', archived: false },
              { name: 'fourth', archived: false },
              { name: 'xy', archived: false },
              { name: 'archived-repo', archived: true },
            ]
          : [
              { name: 'shared', archived: false },
              { name: 'fifth', archived: false },
            ],
      );
    }) as typeof fetch;
    const repos = new OwnerRepos(
      ['wetwarehq', 'wetwareorg'],
      'github-token',
      mkdtempSync(join(tmpdir(), 'disco-owner-repos-')),
      fetchFn,
    );

    await repos.prepare();

    expect(requests.map((request) => request.url).sort()).toEqual([
      'https://api.github.com/users/wetwarehq/repos?per_page=100&type=owner',
      'https://api.github.com/users/wetwareorg/repos?per_page=100&type=owner',
    ]);
    expect(requests[0]!.headers.get('authorization')).toBe('Bearer github-token');
    expect(repos.match('xalpha ALPHA_ alpha second-repoX x-second-repo second-repo shared third_repo fourth fifth xy')).toEqual([
      'wetwarehq/alpha',
      'wetwarehq/second-repo',
      'wetwarehq/shared',
    ]);
    expect(repos.match('alpha second-repo shared third_repo fourth fifth', ['wetwarehq/second-repo'])).toEqual([
      'wetwarehq/alpha',
      'wetwarehq/shared',
      'wetwarehq/third_repo',
    ]);
    expect(repos.match('shared')).toEqual(['wetwarehq/shared']);
    expect(repos.match('archived-repo')).toEqual([]);
    expect(repos.match('xy')).toEqual([]);
  });

  it('merges subsequent pages of owner repositories', async () => {
    const requests: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      requests.push(String(input));
      return jsonResponse(
        requests.length === 1
          ? Array.from({ length: 100 }, (_, index) => ({ name: `repo-${index}`, archived: false }))
          : [{ name: 'second-page', archived: false }],
      );
    }) as typeof fetch;
    const repos = new OwnerRepos(
      ['wetwarehq'],
      undefined,
      mkdtempSync(join(tmpdir(), 'disco-owner-repos-pages-')),
      fetchFn,
    );

    await repos.prepare();

    expect(requests).toEqual([
      'https://api.github.com/users/wetwarehq/repos?per_page=100&type=owner',
      'https://api.github.com/users/wetwarehq/repos?per_page=100&type=owner&page=2',
    ]);
    expect(repos.match('repo-0 second-page')).toEqual(['wetwarehq/repo-0', 'wetwarehq/second-page']);
  });

  it('refreshes after the one-hour TTL and continues serving the previous list on failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disco-owner-repos-ttl-'));
    let now = 0;
    let calls = 0;
    let fail = false;
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchFn = (async () => {
      calls++;
      if (fail) throw new Error('offline');
      return jsonResponse([{ name: calls === 1 ? 'old-repo' : 'new-repo', archived: false }]);
    }) as typeof fetch;
    const repos = new OwnerRepos(['wetwarehq'], undefined, dir, fetchFn, () => now);

    await repos.prepare();
    expect(repos.match('old-repo')).toEqual(['wetwarehq/old-repo']);
    now = OWNER_REPOS_TTL_MS - 1;
    await repos.prepare();
    expect(calls).toBe(1);
    now = OWNER_REPOS_TTL_MS + 1;
    fail = true;
    await repos.prepare();
    await vi.waitFor(() => expect(calls).toBe(2));
    await vi.waitFor(() => expect(warning).toHaveBeenCalled());
    expect(repos.match('old-repo')).toEqual(['wetwarehq/old-repo']);
    warning.mockRestore();
  });

  it('times out hanging listing requests and returns the fail-soft empty result', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const signals: AbortSignal[] = [];
    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      const signal = init?.signal;
      if (!signal) throw new Error('missing abort signal');
      signals.push(signal);
      return new Promise<Response>((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }) as typeof fetch;
    const repos = new OwnerRepos(
      ['wetwarehq'],
      undefined,
      mkdtempSync(join(tmpdir(), 'disco-owner-repos-timeout-')),
      fetchFn,
    );

    try {
      await repos.prepare();
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(true);
      expect(repos.match('repo')).toEqual([]);
      expect(warning).toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  }, 10_000);

  it('refreshes stale results in the background and serves them from disk in a new instance', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disco-owner-repos-disk-'));
    let now = 0;
    let calls = 0;
    let release: (() => void) | undefined;
    const fetchFn = (async () => {
      calls++;
      if (calls > 1) await new Promise<void>((resolve) => (release = resolve));
      return jsonResponse([{ name: calls === 1 ? 'disk-repo' : 'fresh-repo', archived: false }]);
    }) as typeof fetch;
    const first = new OwnerRepos(['wetwarehq'], undefined, dir, fetchFn, () => now);

    await first.prepare();
    now = OWNER_REPOS_TTL_MS + 1;
    await first.prepare();
    expect(first.match('disk-repo')).toEqual(['wetwarehq/disk-repo']);
    await vi.waitFor(() => expect(release).toBeDefined());
    release!();
    await vi.waitFor(() => expect(first.match('fresh-repo')).toEqual(['wetwarehq/fresh-repo']));

    const secondFetch = vi.fn(async () => {
      throw new Error('should use disk cache');
    }) as unknown as typeof fetch;
    const second = new OwnerRepos(['wetwarehq'], undefined, dir, secondFetch, () => now);
    await second.prepare();

    expect(second.match('fresh-repo')).toEqual(['wetwarehq/fresh-repo']);
    expect(secondFetch).not.toHaveBeenCalled();
  });
});

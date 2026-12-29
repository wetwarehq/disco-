export type Fetch = typeof fetch;

/** Reads files from GitHub with ETag revalidation, so unchanged specbases cost no rate limit. */
export class GitHubReader {
  private cache = new Map<string, { etag: string; text: string }>();

  constructor(
    private token?: string,
    private fetchFn: Fetch = fetch,
  ) {}

  async read(repo: string, path: string): Promise<string | null> {
    const key = `${repo}:${path}`;
    const hit = this.cache.get(key);
    const headers: Record<string, string> = {
      accept: 'application/vnd.github.raw+json',
      'user-agent': 'wetware-disco',
      'x-github-api-version': '2022-11-28',
    };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (hit) headers['if-none-match'] = hit.etag;
    const res = await this.fetchFn(`https://api.github.com/repos/${repo}/contents/${path}`, { headers });
    if (res.status === 304 && hit) return hit.text;
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub ${res.status} reading ${key}`);
    const text = await res.text();
    const etag = res.headers.get('etag');
    if (etag) this.cache.set(key, { etag, text });
    return text;
  }

  async checkPrOutcome(prUrl: string): Promise<'merged' | 'reverted' | 'closed' | 'ci_failed' | null> {
    const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/.exec(prUrl);
    if (!match) return null;
    const [, repo, number] = match;
    const signal = AbortSignal.timeout(10_000);
    const get = async (path: string) => {
      const response = await this.fetchFn(`https://api.github.com${path}`, {
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': 'wetware-disco',
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        signal,
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`GitHub PR outcome API ${response.status}`);
      return response.json();
    };
    const pr = await get(`/repos/${repo}/pulls/${number}`);
    const isSha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
    if (pr.merged === true) {
      if (!isSha(pr.merge_commit_sha)) return 'merged';
      const marker = new RegExp(`^This reverts commit ${pr.merge_commit_sha}[.,]`, 'm');
      const query = encodeURIComponent(`repo:${repo} "${pr.merge_commit_sha}"`);
      const matches = await get(`/search/commits?q=${query}`);
      return matches.items?.some((item: { commit?: { message?: string } }) =>
        marker.test(item.commit?.message ?? '')) ? 'reverted' : 'merged';
    }
    if (pr.state === 'closed') return 'closed';
    if (pr.state !== 'open' || !isSha(pr.head?.sha)) return null;
    const commit = `/repos/${repo}/commits/${pr.head.sha}`;
    const [status, checks] = await Promise.all([
      get(`${commit}/status`),
      get(`${commit}/check-runs?filter=latest&per_page=100`),
    ]);
    if (status.state === 'failure' || status.state === 'error' ||
      checks.check_runs?.some((run: { conclusion?: string }) =>
        run.conclusion === 'failure' || run.conclusion === 'timed_out' || run.conclusion === 'startup_failure')) {
      return 'ci_failed';
    }
    return null;
  }
}

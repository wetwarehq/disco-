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
}

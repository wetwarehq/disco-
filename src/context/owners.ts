import { join } from 'node:path';
import { readJson, warnCacheRefresh, writeJsonAtomic } from './cache.js';
import type { Fetch } from './github.js';

export const OWNER_REPOS_TTL_MS = 60 * 60_000;

interface CachedRepos {
  at: number;
  repos: string[];
}

function isCachedRepos(value: unknown): value is CachedRepos {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<CachedRepos>;
  return (
    typeof candidate.at === 'number' &&
    Number.isFinite(candidate.at) &&
    Array.isArray(candidate.repos) &&
    candidate.repos.every((repo) => typeof repo === 'string')
  );
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function appearsAsWord(text: string, name: string): number | null {
  const match = new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegExp(name)}(?![\\p{L}\\p{N}_-])`, 'iu').exec(text);
  return match?.index ?? null;
}

export class OwnerRepos {
  private cache = new Map<string, CachedRepos>();
  private inFlight = new Map<string, Promise<CachedRepos>>();
  private background = new Set<string>();
  private cacheDir: string;

  constructor(
    private owners: string[],
    private token: string | undefined,
    dataDir: string,
    private fetchFn: Fetch = fetch,
    private now: () => number = Date.now,
    private ttlMs = OWNER_REPOS_TTL_MS,
  ) {
    this.cacheDir = join(dataDir, 'cache', 'runtime-spec-owners');
  }

  async prepare(): Promise<void> {
    await Promise.all(this.owners.map((owner) => this.load(owner)));
  }

  match(text: string, excluded: readonly string[] = []): string[] {
    const excludedRepos = new Set(excluded.map((repo) => repo.toLowerCase()));
    const byName = new Map<string, string>();
    for (const owner of this.owners) {
      for (const name of this.cache.get(owner)?.repos ?? []) {
        const key = name.toLowerCase();
        if (name.length >= 3 && !byName.has(key)) byName.set(key, `${owner}/${name}`);
      }
    }

    const matches: { index: number; repo: string }[] = [];
    for (const [name, repo] of byName) {
      if (excludedRepos.has(repo.toLowerCase())) continue;
      const index = appearsAsWord(text, name);
      if (index !== null) matches.push({ index, repo });
    }
    matches.sort((left, right) => left.index - right.index);
    return matches.slice(0, 3).map(({ repo }) => repo);
  }

  private cachePath(owner: string): string {
    return join(this.cacheDir, `${encodeURIComponent(owner)}.json`);
  }

  private async load(owner: string): Promise<void> {
    let cached = this.cache.get(owner);
    if (!cached) {
      const disk = await readJson(this.cachePath(owner));
      if (isCachedRepos(disk)) {
        cached = disk;
        this.cache.set(owner, cached);
      }
    }
    if (cached) {
      if (this.now() - cached.at >= this.ttlMs) this.refreshInBackground(owner);
      return;
    }
    try {
      await this.refresh(owner);
    } catch (error) {
      this.warn(owner, error);
    }
  }

  private refresh(owner: string): Promise<CachedRepos> {
    const pending = this.inFlight.get(owner);
    if (pending) return pending;
    const promise = (async () => {
      const headers: Record<string, string> = {
        accept: 'application/vnd.github+json',
        'user-agent': 'wetware-disco',
        'x-github-api-version': '2022-11-28',
      };
      if (this.token) headers.authorization = `Bearer ${this.token}`;
      const endpoint = `https://api.github.com/users/${encodeURIComponent(owner)}/repos?per_page=100&type=owner`;
      const repos: string[] = [];
      for (let page = 1; page <= 5; page++) {
        const url = page === 1 ? endpoint : `${endpoint}&page=${page}`;
        const response = await this.fetchFn(url, { headers, signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error(`GitHub ${response.status} listing ${owner}`);
        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          throw new Error(`GitHub returned invalid repository data for ${owner}`);
        }
        if (!Array.isArray(payload)) throw new Error(`GitHub returned invalid repository data for ${owner}`);
        repos.push(
          ...payload.flatMap((item) => {
            const repo = record(item);
            return repo && repo.archived !== true && typeof repo.name === 'string' && repo.name ? [repo.name] : [];
          }),
        );
        if (payload.length < 100) break;
      }
      const value = { at: this.now(), repos };
      this.cache.set(owner, value);
      await writeJsonAtomic(this.cachePath(owner), value);
      return value;
    })();
    this.inFlight.set(owner, promise);
    void promise
      .finally(() => {
        if (this.inFlight.get(owner) === promise) this.inFlight.delete(owner);
      })
      .catch(() => {});
    return promise;
  }

  private refreshInBackground(owner: string): void {
    if (this.background.has(owner)) return;
    this.background.add(owner);
    void this.refresh(owner)
      .catch((error: unknown) => this.warn(owner, error))
      .finally(() => this.background.delete(owner));
  }

  private warn(owner: string, error: unknown): void {
    warnCacheRefresh('runtime spec owner refresh failed', {
      owner,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

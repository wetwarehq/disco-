import { join } from 'node:path';
import { readJson, warnCacheRefresh, writeJsonAtomic } from './cache.js';
import type { GitHubReader } from './github.js';
import { parseIndex, parseNodes, rank, type IndexRow } from './og.js';

export interface Specbase {
  repo: string;
  /** Router text from `docs/read-repository.md`, else `SPEC.md`, else `README.md`. */
  router: string | null;
  rows: IndexRow[];
  og: string | null;
}

interface CachedSpecbase {
  value: Specbase;
  at: number;
}

function isSpecbase(value: unknown, repo: string): value is Specbase {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<Specbase>;
  return (
    candidate.repo === repo &&
    (candidate.router === null || typeof candidate.router === 'string') &&
    (candidate.og === null || typeof candidate.og === 'string') &&
    Array.isArray(candidate.rows) &&
    candidate.rows.every(
      (row) =>
        row &&
        typeof row.id === 'string' &&
        typeof row.type === 'string' &&
        Array.isArray(row.keywords) &&
        row.keywords.every((keyword) => typeof keyword === 'string'),
    )
  );
}

/** Persists specbases and refreshes stale values without blocking prompt construction. */
export class SpecbaseCache {
  private cache = new Map<string, CachedSpecbase>();
  private inFlight = new Map<string, Promise<Specbase>>();
  private background = new Set<string>();

  constructor(
    private gh: GitHubReader,
    private dir: string,
    private refreshMs = 10 * 60_000,
    private now: () => number = Date.now,
  ) {}

  async get(repo: string): Promise<Specbase> {
    const cached = this.cache.get(repo);
    if (cached) {
      if (this.now() - cached.at < this.refreshMs) return cached.value;
      this.refreshInBackground(repo);
      return cached.value;
    }

    const disk = await readJson(this.cachePath(repo));
    if (isSpecbase(disk, repo)) {
      const current = this.cache.get(repo);
      if (current) {
        if (this.now() - current.at >= this.refreshMs) this.refreshInBackground(repo);
        return current.value;
      }
      this.cache.set(repo, { value: disk, at: Number.NEGATIVE_INFINITY });
      this.refreshInBackground(repo);
      return disk;
    }

    return this.load(repo);
  }

  private cachePath(repo: string): string {
    const file = repo.split('/').map(encodeURIComponent).join('__');
    return join(this.dir, `${file}.json`);
  }

  private load(repo: string): Promise<Specbase> {
    const pending = this.inFlight.get(repo);
    if (pending) return pending;
    const promise = (async () => {
      const value = await loadSpecbase(this.gh, repo);
      await writeJsonAtomic(this.cachePath(repo), value);
      this.cache.set(repo, { value, at: this.now() });
      return value;
    })();
    this.inFlight.set(repo, promise);
    void promise
      .finally(() => {
        if (this.inFlight.get(repo) === promise) this.inFlight.delete(repo);
      })
      .catch(() => {});
    return promise;
  }

  private refreshInBackground(repo: string): void {
    if (this.background.has(repo)) return;
    this.background.add(repo);
    void this.load(repo)
      .catch((error: unknown) =>
        warnCacheRefresh('specbase cache refresh failed', {
          repo,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
      .finally(() => this.background.delete(repo));
  }
}

export async function loadSpecbase(gh: GitHubReader, repo: string): Promise<Specbase> {
  const name = repo.split('/')[1]!;
  const [og, router, spec] = await Promise.all([
    gh.read(repo, `ooc/${name}.og`),
    gh.read(repo, 'docs/read-repository.md'),
    gh.read(repo, 'SPEC.md'),
  ]);
  const readme = router === null && spec === null ? await gh.read(repo, 'README.md') : null;
  return { repo, router: router ?? spec ?? readme, rows: og ? parseIndex(og) : [], og };
}

const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n[truncated]` : s);

/** Stable per-repo block for the cached prompt prefix: the router and the index rows only. */
export function routeIndex(s: Specbase): string {
  const rows = s.rows.map((r) => `${r.id} | ${r.type} | ${r.keywords.join(', ')}`).join('\n');
  return [`## Specbase ${s.repo}`, s.router ? cap(s.router, 6000) : '', rows ? `### Index\n${rows}` : '']
    .filter(Boolean)
    .join('\n\n');
}

/** Nodes selected for one message; `ids` overrides keyword ranking (classifier output). */
export function selectNodes(s: Specbase, text: string, ids?: string[], limit = 4): string[] {
  if (!s.og) return [];
  const nodes = parseNodes(s.og);
  const chosen = ids ?? rank(s.rows, text).slice(0, limit).map((r) => r.row.id);
  return chosen.flatMap((id) => {
    const n = nodes.get(id);
    return n ? [`<!-- ${s.repo} -->\n${cap(n.body, 4000)}`] : [];
  });
}

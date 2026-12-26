import { readJson, warnCacheRefresh, writeJsonAtomic } from './cache.js';
import type { Fetch } from './github.js';

export interface IssueDigest {
  identifier: string;
  title: string;
  state: string;
  parent: string | null;
  summary: string;
}

const QUERY = `query($team: String!) {
  issues(first: 100, filter: { team: { key: { eq: $team } }, state: { type: { nin: ["completed", "canceled"] } } }) {
    nodes { identifier title description state { name } parent { identifier } }
  }
}`;

export interface LinearDigestOptions {
  cachePath?: string;
  now?: () => number;
}

function isIssueDigest(value: unknown): value is IssueDigest {
  if (!value || typeof value !== 'object') return false;
  const issue = value as Partial<IssueDigest>;
  return (
    typeof issue.identifier === 'string' &&
    typeof issue.title === 'string' &&
    typeof issue.state === 'string' &&
    (issue.parent === null || typeof issue.parent === 'string') &&
    typeof issue.summary === 'string'
  );
}

function isCachedDigest(value: unknown, team: string): value is { team: string; issues: IssueDigest[] } {
  if (!value || typeof value !== 'object') return false;
  const digest = value as { team?: unknown; issues?: unknown };
  return digest.team === team && Array.isArray(digest.issues) && digest.issues.every(isIssueDigest);
}

/** Open issues of one team, compressed to a line each and refreshed at most every `ttlMs`. */
export class LinearDigest {
  private cached: { at: number; issues: IssueDigest[] } | null = null;
  private pending: Promise<IssueDigest[]> | null = null;
  private background = false;
  private cachePath?: string;
  private nowFn: () => number;

  constructor(
    private apiKey: string,
    private team: string,
    private fetchFn: Fetch = fetch,
    private ttlMs = 5 * 60_000,
    options: LinearDigestOptions = {},
  ) {
    this.cachePath = options.cachePath;
    this.nowFn = options.now ?? Date.now;
  }

  async issues(now = this.nowFn()): Promise<IssueDigest[]> {
    if (!this.cached && this.cachePath) {
      const disk = await readJson(this.cachePath);
      if (isCachedDigest(disk, this.team)) {
        this.cached = { at: Number.NEGATIVE_INFINITY, issues: disk.issues };
      }
    }
    if (this.cached) {
      if (now - this.cached.at < this.ttlMs) return this.cached.issues;
      this.refreshInBackground(now);
      return this.cached.issues;
    }
    return this.load(now);
  }

  private load(now: number): Promise<IssueDigest[]> {
    if (this.pending) return this.pending;
    const promise = (async () => {
      const issues = await this.fetchIssues();
      if (this.cachePath) await writeJsonAtomic(this.cachePath, { team: this.team, issues });
      this.cached = { at: now, issues };
      return issues;
    })();
    this.pending = promise;
    void promise
      .finally(() => {
        if (this.pending === promise) this.pending = null;
      })
      .catch(() => {});
    return promise;
  }

  private refreshInBackground(now: number): void {
    if (this.background) return;
    this.background = true;
    void this.load(now)
      .catch((error: unknown) =>
        warnCacheRefresh('linear cache refresh failed', {
          team: this.team,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
      .finally(() => {
        this.background = false;
      });
  }

  private async fetchIssues(): Promise<IssueDigest[]> {
    const res = await this.fetchFn('https://api.linear.app/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: this.apiKey },
      body: JSON.stringify({ query: QUERY, variables: { team: this.team } }),
    });
    if (!res.ok) throw new Error(`Linear ${res.status}`);
    const json = (await res.json()) as {
      data?: { issues: { nodes: { identifier: string; title: string; description: string | null; state: { name: string }; parent: { identifier: string } | null }[] } };
      errors?: { message: string }[];
    };
    if (!json.data) throw new Error(`Linear: ${json.errors?.[0]?.message ?? 'no data'}`);
    const issues = json.data.issues.nodes.map((n) => ({
      identifier: n.identifier,
      title: n.title,
      state: n.state.name,
      parent: n.parent?.identifier ?? null,
      summary: (n.description ?? '').replace(/\s+/g, ' ').slice(0, 400),
    }));
    return issues;
  }
}

/** Issues the message names (`WET-198`) or whose title words it shares; empty when none are relevant. */
export function selectIssues(issues: IssueDigest[], text: string, limit = 5): IssueDigest[] {
  const lower = text.toLowerCase();
  const named = new Set((text.toUpperCase().match(/\b[A-Z]{2,5}-\d+\b/g) ?? []));
  const w = new Set(lower.split(/[^a-z0-9]+/).filter((x) => x.length > 3));
  return issues
    .map((i) => {
      let score = named.has(i.identifier) ? 100 : 0;
      for (const t of i.title.toLowerCase().split(/[^a-z0-9]+/)) if (t.length > 3 && w.has(t)) score++;
      return { i, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.i);
}

export function formatIssues(issues: IssueDigest[]): string {
  return issues
    .map((i) => `- ${i.identifier} [${i.state}]${i.parent ? ` (child of ${i.parent})` : ''} ${i.title}${i.summary ? `: ${i.summary}` : ''}`)
    .join('\n');
}

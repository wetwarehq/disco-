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

/** Open issues of one team, compressed to a line each and refreshed at most every `ttlMs`. */
export class LinearDigest {
  private cached: { at: number; issues: IssueDigest[] } | null = null;

  constructor(
    private apiKey: string,
    private team: string,
    private fetchFn: Fetch = fetch,
    private ttlMs = 5 * 60_000,
  ) {}

  async issues(now = Date.now()): Promise<IssueDigest[]> {
    if (this.cached && now - this.cached.at < this.ttlMs) return this.cached.issues;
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
    this.cached = { at: now, issues };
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

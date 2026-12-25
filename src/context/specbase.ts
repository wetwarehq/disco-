import type { GitHubReader } from './github.js';
import { parseIndex, parseNodes, rank, type IndexRow } from './og.js';

export interface Specbase {
  repo: string;
  /** `docs/read-repository.md`, or `SPEC.md` when the repo has no router. */
  router: string | null;
  rows: IndexRow[];
  og: string | null;
}

export async function loadSpecbase(gh: GitHubReader, repo: string): Promise<Specbase> {
  const name = repo.split('/')[1]!;
  const [og, router, spec] = await Promise.all([
    gh.read(repo, `ooc/${name}.og`),
    gh.read(repo, 'docs/read-repository.md'),
    gh.read(repo, 'SPEC.md'),
  ]);
  return { repo, router: router ?? spec, rows: og ? parseIndex(og) : [], og };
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

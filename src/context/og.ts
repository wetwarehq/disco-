export interface IndexRow {
  id: string;
  type: string;
  keywords: string[];
}

export interface OgNode {
  id: string;
  body: string;
}

/** Parses the `::index` block of an `ooc/<repo>.og` route graph. */
export function parseIndex(og: string): IndexRow[] {
  const m = /^::index\n([\s\S]*?)^::end/m.exec(og);
  if (!m?.[1]) return [];
  const rows: IndexRow[] = [];
  for (const line of m[1].split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const cols = line.split('|').map((c) => c.trim());
    const [id, type] = cols;
    if (!id || !type) continue;
    rows.push({ id, type, keywords: (cols[4] ?? '').split(',').map((k) => k.trim().toLowerCase()).filter(Boolean) });
  }
  return rows;
}

export function parseNodes(og: string): Map<string, OgNode> {
  const out = new Map<string, OgNode>();
  const re = /^::node \[id=(\S+)[^\]]*\]\n([\s\S]*?)(?=^::node |(?![\s\S]))/gm;
  for (const m of og.matchAll(re)) out.set(m[1]!, { id: m[1]!, body: m[0].trimEnd() });
  return out;
}

const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9/_:.-]+/).filter((w) => w.length > 2));

/** Keyword-overlap score of every row against the message; highest first, zero scores dropped. */
export function rank(rows: IndexRow[], text: string): { row: IndexRow; score: number }[] {
  const w = words(text);
  return rows
    .map((row) => {
      let score = w.has(row.id.toLowerCase()) ? 2 : 0;
      for (const k of row.keywords) if (w.has(k) || k.split(/[\s-]+/).some((p) => p.length > 2 && w.has(p))) score++;
      return { row, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score);
}

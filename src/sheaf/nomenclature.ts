export interface NomenclatureSplit {
  /** Deduplicated, sorted exact symbolic identifiers (never embedded). */
  symbols: string[];
  /** Prose with all symbolic identifiers stripped prior to embedding. */
  maskedProse: string;
}

export interface LatticeOverlap {
  shared: string[];
  /** Exact symbolic lattice affinity in [0, 1] (Otsuka-Ochiai / set-cosine). */
  score: number;
}

interface PatternSpec {
  regex: RegExp;
  group?: number;
}

const PATTERNS: PatternSpec[] = [
  // Backticked inline identifiers / expressions (2..80 chars)
  { regex: /`([^`\n]{2,80})`/g, group: 1 },
  // Protocol & wire tags: %og-dah/1, git/1, bit/1, netmap/1, surface1/git-1
  { regex: /(?<![A-Za-z0-9_])(%[a-z][a-z0-9_-]*\/\d+|(?:git|bit|netmap|surface\d+)\/[a-z0-9_-]+)/gi },
  // Linear issue IDs: WET-198, MCHU-91
  { regex: /\b([A-Z]{2,10}-\d{1,6})\b/g, group: 1 },
  // Bracketed wetware module tags: [threads]manage-cellular-sheafs, [os]disco
  { regex: /(\[[a-z0-9_-]{2,32}\][a-z0-9_-]*)/gi, group: 1 },
  // File paths with extension: src/ledger/git1.ts, models/orthogonal.py
  { regex: /(?<![A-Za-z0-9_:/])((?:\.{0,2}\/)?(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8})\b/g, group: 1 },
  // GitHub owner/repo references (avoiding URLs)
  { regex: /(?<![A-Za-z0-9_:/.-])([a-zA-Z0-9][a-zA-Z0-9_-]{1,38}\/[a-zA-Z0-9_.-]{1,64})(?![A-Za-z0-9_./-])/g, group: 1 },
  // CLI flags: --embeddings, --except:nomenclature, --allow-compaction
  { regex: /(?<![A-Za-z0-9_-])(--[a-z][a-z0-9_:-]{1,48})\b/gi, group: 1 },
  // Slash commands & colon callsigns: /build, /recurse, :from-core
  { regex: /(?:^|(?<=\s))([/:][a-z][a-z0-9_-]{1,31})\b/g, group: 1 },
];

const IGNORE_SLASH_PAIRS = new Set([
  'and/or',
  'yes/no',
  'true/false',
  'on/off',
  'in/out',
  'up/down',
  'read/write',
  'input/output',
  'client/server',
  'http/https',
]);

function isNumericRatio(token: string): boolean {
  return /^\d+\/\d+$/.test(token);
}

/**
 * Separates exact symbolic nomenclature from prose (`--except:nomenclature`).
 * Symbols are matched strictly by exact equality on the lattice lane and stripped
 * before prose is passed to embeddings.
 */
export function extractNomenclature(text: string): NomenclatureSplit {
  if (!text) return { symbols: [], maskedProse: '' };
  const symbols = new Set<string>();
  // Strip URLs first so URL path segments aren't misread as owner/repo, while keeping host/repo if GitHub
  const ranges: Array<[number, number]> = [];

  const urlRegex = /https?:\/\/[^\s<>)\]]+/gi;
  for (const match of text.matchAll(urlRegex)) {
    const raw = match[0];
    const start = match.index ?? 0;
    ranges.push([start, start + raw.length]);
    const gh = raw.match(/^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i);
    if (gh?.[1]) symbols.add(gh[1].replace(/\.git$/i, ''));
    const linear = raw.match(/^https?:\/\/linear\.app\/[^/]+\/issue\/([A-Z]{2,10}-\d{1,6})/i);
    if (linear?.[1]) symbols.add(linear[1].toUpperCase());
  }

  for (const { regex, group } of PATTERNS) {
    regex.lastIndex = 0;
    for (const match of text.matchAll(regex)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (ranges.some(([rs, re]) => start >= rs && end <= re)) continue;
      const candidate = (group !== undefined ? match[group] : match[0])?.trim();
      if (!candidate) continue;
      const lower = candidate.toLowerCase();
      if (IGNORE_SLASH_PAIRS.has(lower) || isNumericRatio(candidate)) continue;
      symbols.add(candidate);
      ranges.push([start, end]);
    }
  }

  // Merge masking ranges and blank them out of prose
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && start <= prev[1]) {
      prev[1] = Math.max(prev[1], end);
    } else {
      merged.push([start, end]);
    }
  }

  let masked = '';
  let cursor = 0;
  for (const [start, end] of merged) {
    masked += text.slice(cursor, start) + ' ';
    cursor = end;
  }
  masked += text.slice(cursor);
  const maskedProse = masked.replace(/\s+/g, ' ').trim();

  return {
    symbols: [...symbols].sort((a, b) => a.localeCompare(b)),
    maskedProse,
  };
}

/**
 * Exact symbolic lattice meet N_u ∩ N_v with Otsuka-Ochiai (set-cosine) score in [0, 1].
 * Never uses fuzzy or embedding similarity.
 */
export function nomenclatureLatticeOverlap(a: readonly string[], b: readonly string[]): LatticeOverlap {
  if (a.length === 0 || b.length === 0) return { shared: [], score: 0 };
  const setB = new Set(b);
  const shared: string[] = [];
  for (const sym of a) {
    if (setB.has(sym)) shared.push(sym);
  }
  if (shared.length === 0) return { shared: [], score: 0 };
  const score = shared.length / Math.sqrt(a.length * b.length);
  return { shared: shared.sort((x, y) => x.localeCompare(y)), score: Math.min(1, score) };
}

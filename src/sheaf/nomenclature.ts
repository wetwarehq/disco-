import { createHash } from 'node:crypto';

export interface NomenclatureSplit {
  /** Sorted, deduplicated exact symbolic tokens (matched strictly, never embedded). */
  tokens: string[];
  /** Nomenclature-stripped prose safe for dense semantic embeddings. */
  prose: string;
  /** SHA-256 hex of `prose` for embedding cache keying. */
  proseHash: string;
}

export interface NomenclatureOptions {
  /** Fleet/channel/bot/persona/specbase names to treat as exact nomenclature. */
  knownNames?: Iterable<string>;
}

const FENCED_CODE_RE = /```[\s\S]*?```/g;
const URL_RE = /https?:\/\/[^\s<>()]+/gi;
const INLINE_CODE_RE = /`([^`\n]{1,120})`/g;
const LINEAR_ISSUE_RE = /\b([A-Z]{2,10}-\d+)\b/g;
const PERCENT_PROTO_RE = /(%[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9._-]+)+)/gi;
const VERSIONED_PROTO_RE = /\b([a-z][a-z0-9_-]{1,20}\/\d+(?:\.\d+)*)\b/g;
const QUALIFIED_TERM_RE = /\b([a-zA-Z][a-zA-Z0-9_-]{1,40}(?:::[a-zA-Z0-9_-]{1,40})+)\b/g;
const FILE_PATH_RE = /(?<![a-zA-Z0-9_])((?:\.{0,2}\/)?(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,8}|[a-zA-Z0-9_-]+\.(?:ts|tsx|js|mjs|cjs|py|rs|go|sol|sql|json|toml|ya?ml|hcl|md|sh|og))\b/g;
const REPO_SLUG_RE = /(?<![a-zA-Z0-9_./:-])([a-zA-Z0-9][a-zA-Z0-9_.-]{1,38}\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99})(?![a-zA-Z0-9_./-])/g;
const SLASH_OR_RUBRIC_RE = /(^|[\s(])(\/[a-z][a-z0-9_-]{1,31}|:[a-z][a-z0-9_-]{1,31})\b/g;
const IDENTIFIER_RE = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|[a-z]+(?:_[a-z0-9]+)+|[a-z]+[A-Z][a-zA-Z0-9]*|[A-Z][a-z0-9]+[A-Z][a-zA-Z0-9]*)\b/g;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function addToken(set: Set<string>, prefix: string, raw: string): void {
  const cleaned = raw.trim();
  if (!cleaned || cleaned.length > 120) return;
  set.add(`${prefix}:${cleaned}`);
}

/**
 * Separates exact nomenclature (IDs, repos, paths, commands, code symbols,
 * protocol tags, and known fleet names) from conceptual prose.
 *
 * Implements `--except:nomenclature`: symbolic tokens stay on the exact lattice
 * lane and are masked out before dense embedding generation so vectors never
 * conflate distinct identifiers (e.g. `WET-197` vs `WET-198`, `git/1` vs `bit/1`).
 */
export function splitNomenclature(text: string, options: NomenclatureOptions = {}): NomenclatureSplit {
  const tokens = new Set<string>();
  let masked = text;

  // 1. Extract identifiers inside fenced code blocks, then strip the blocks from prose.
  masked = masked.replace(FENCED_CODE_RE, (block) => {
    for (const m of block.matchAll(LINEAR_ISSUE_RE)) addToken(tokens, 'issue', m[1]!);
    for (const m of block.matchAll(PERCENT_PROTO_RE)) addToken(tokens, 'proto', m[1]!.toLowerCase());
    for (const m of block.matchAll(FILE_PATH_RE)) addToken(tokens, 'path', m[1]!);
    for (const m of block.matchAll(IDENTIFIER_RE)) addToken(tokens, 'sym', m[1]!);
    return ' ';
  });

  // 2. Strip URLs from prose while preserving GitHub repo slugs if present.
  masked = masked.replace(URL_RE, (url) => {
    const gh = /^https?:\/\/github\.com\/([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)/i.exec(url);
    if (gh?.[1]) addToken(tokens, 'repo', gh[1].replace(/\.git$/i, '').toLowerCase());
    return ' ';
  });

  const knownNameSet = new Set(
    options.knownNames
      ? [...options.knownNames].map((n) => n.trim().toLowerCase()).filter((n) => n.length >= 2)
      : [],
  );

  // 3. Extract inline code spans using the same typed nomenclature keys as plain text
  //    so backticked paths/protocols/repos match unformatted mentions identically.
  masked = masked.replace(INLINE_CODE_RE, (_, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed) {
      let matchedTyped = false;
      for (const m of trimmed.matchAll(LINEAR_ISSUE_RE)) {
        addToken(tokens, 'issue', m[1]!);
        matchedTyped = true;
      }
      for (const m of trimmed.matchAll(PERCENT_PROTO_RE)) {
        addToken(tokens, 'proto', m[1]!.toLowerCase());
        matchedTyped = true;
      }
      for (const m of trimmed.matchAll(VERSIONED_PROTO_RE)) {
        addToken(tokens, 'proto', m[1]!.toLowerCase());
        matchedTyped = true;
      }
      for (const m of trimmed.matchAll(FILE_PATH_RE)) {
        addToken(tokens, 'path', m[1]!);
        matchedTyped = true;
      }
      if (!matchedTyped) {
        for (const m of trimmed.matchAll(REPO_SLUG_RE)) {
          const slug = m[1]!;
          const [left, right] = slug.split('/');
          if (
            left &&
            right &&
            !(
              /^(and|or|yes|no|true|false|read|write|on|off|in|out)$/i.test(left) &&
              /^(and|or|yes|no|true|false|read|write|on|off|in|out)$/i.test(right)
            )
          ) {
            addToken(tokens, 'repo', slug.toLowerCase());
            matchedTyped = true;
          }
        }
      }
      if (!matchedTyped && /^\/[a-z][a-z0-9_-]{1,24}$/i.test(trimmed)) {
        addToken(tokens, 'cmd', trimmed.toLowerCase());
        matchedTyped = true;
      }
      if (!matchedTyped && knownNameSet.has(trimmed.toLowerCase())) {
        addToken(tokens, 'name', trimmed.toLowerCase());
        matchedTyped = true;
      }
      if (!matchedTyped) {
        if (/^[a-zA-Z0-9_.:/@%-]+$/.test(trimmed)) {
          addToken(tokens, 'sym', trimmed);
        } else {
          for (const m of trimmed.matchAll(IDENTIFIER_RE)) addToken(tokens, 'sym', m[1]!);
        }
      }
    }
    return ' ';
  });

  // 4. Exact Linear issue IDs (e.g. WET-198, MCHU-91).
  masked = masked.replace(LINEAR_ISSUE_RE, (_, id: string) => {
    addToken(tokens, 'issue', id);
    return ' ';
  });

  // 5. Protocol / format tags (e.g. %og-dah/1, git/1, bit/1).
  masked = masked.replace(PERCENT_PROTO_RE, (_, tag: string) => {
    addToken(tokens, 'proto', tag.toLowerCase());
    return ' ';
  });
  masked = masked.replace(VERSIONED_PROTO_RE, (_, tag: string) => {
    addToken(tokens, 'proto', tag.toLowerCase());
    return ' ';
  });

  // 6. Qualified wetware terms (e.g. join-semilattice::DAH, models::chat).
  masked = masked.replace(QUALIFIED_TERM_RE, (_, term: string) => {
    addToken(tokens, 'sym', term);
    return ' ';
  });

  // 7. File paths & known source/config filenames.
  masked = masked.replace(FILE_PATH_RE, (_, filePath: string) => {
    addToken(tokens, 'path', filePath);
    return ' ';
  });

  // 8. GitHub owner/repo slugs.
  masked = masked.replace(REPO_SLUG_RE, (_, slug: string) => {
    // Avoid natural-language slashes like "and/or" or "read/write".
    const cleanSlug = slug.replace(/\.+$/, '');
    const [left, right] = cleanSlug.split('/');
    if (!left || !right) return slug;
    if (/^(and|or|yes|no|true|false|read|write|on|off|in|out)$/i.test(left) && /^(and|or|yes|no|true|false|read|write|on|off|in|out)$/i.test(right)) {
      return slug;
    }
    addToken(tokens, 'repo', cleanSlug.toLowerCase());
    return slug.slice(cleanSlug.length) || ' ';
  });

  // 9. Slash commands and rubric callsigns.
  masked = masked.replace(SLASH_OR_RUBRIC_RE, (_, lead: string, cmd: string) => {
    addToken(tokens, 'cmd', cmd.toLowerCase());
    return lead;
  });

  // 10. Code identifiers (snake_case, camelCase, PascalCase, SCREAMING_SNAKE).
  masked = masked.replace(IDENTIFIER_RE, (_, ident: string) => {
    addToken(tokens, 'sym', ident);
    return ' ';
  });

  // 11. Known fleet nomenclature (bot names, persona names, specbase IDs).
  if (options.knownNames) {
    const uniqueNames = [...new Set([...options.knownNames].map((n) => n.trim()).filter((n) => n.length >= 2))]
      .sort((a, b) => b.length - a.length);
    for (const name of uniqueNames) {
      const re = new RegExp(`(?<![a-zA-Z0-9_-])${escapeRegex(name)}(?![a-zA-Z0-9_-])`, 'gi');
      if (re.test(masked)) {
        addToken(tokens, 'name', name.toLowerCase());
        masked = masked.replace(re, ' ');
      }
    }
  }

  const prose = masked
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();

  const proseHash = createHash('sha256').update(prose, 'utf8').digest('hex');
  return {
    tokens: [...tokens].sort(),
    prose,
    proseHash,
  };
}

/** Exact symbolic Jaccard / Dice overlap between two nomenclature token sets. */
export function nomenclatureOverlap(left: readonly string[], right: readonly string[]): {
  shared: string[];
  score: number;
} {
  if (left.length === 0 || right.length === 0) return { shared: [], score: 0 };
  const rightSet = new Set(right);
  const shared: string[] = [];
  for (const token of left) {
    if (rightSet.has(token)) shared.push(token);
  }
  if (shared.length === 0) return { shared, score: 0 };
  // Dice coefficient: 2|A ∩ B| / (|A| + |B|) rewards shared exact identifiers cleanly.
  const score = (2 * shared.length) / (left.length + right.length);
  return { shared, score };
}

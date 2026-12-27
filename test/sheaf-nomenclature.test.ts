import { describe, expect, it } from 'vitest';
import { nomenclatureOverlap, splitNomenclature } from '../src/sheaf/nomenclature.js';

describe('nomenclature (--except:nomenclature)', () => {
  it('extracts exact identifiers and masks them out of prose for embeddings', () => {
    const split = splitNomenclature(
      'In WET-198 we wired ContextGate in src/fleet/worker.ts to wetwarehq/disco- using git/1 and %og-dah/1 with OPENROUTER_API_KEY via /explore.',
      { knownNames: ['disco', 'hermes'] },
    );

    expect(split.tokens).toContain('issue:WET-198');
    expect(split.tokens).toContain('sym:ContextGate');
    expect(split.tokens).toContain('path:src/fleet/worker.ts');
    expect(split.tokens).toContain('repo:wetwarehq/disco-');
    expect(split.tokens).toContain('proto:git/1');
    expect(split.tokens).toContain('proto:%og-dah/1');
    expect(split.tokens).toContain('sym:OPENROUTER_API_KEY');
    expect(split.tokens).toContain('cmd:/explore');

    // None of the exact nomenclature tokens should leak into embedded prose.
    expect(split.prose).not.toContain('WET-198');
    expect(split.prose).not.toContain('ContextGate');
    expect(split.prose).not.toContain('src/fleet/worker.ts');
    expect(split.prose).not.toContain('wetwarehq/disco-');
    expect(split.prose).not.toContain('git/1');
    expect(split.prose).not.toContain('%og-dah/1');
    expect(split.prose).not.toContain('OPENROUTER_API_KEY');
    expect(split.prose).not.toContain('/explore');
  });

  it('keeps distinct identifiers strictly disjoint on the symbolic lane', () => {
    const a = splitNomenclature('Migrate WET-197 protocol bit/1 to local storage');
    const b = splitNomenclature('Migrate WET-198 protocol git/1 to local storage');

    const overlap = nomenclatureOverlap(a.tokens, b.tokens);
    expect(overlap.shared).toEqual([]);
    expect(overlap.score).toBe(0);
    // Prose is identical once nomenclature is masked out.
    expect(a.prose).toBe(b.prose);
  });

  it('preserves natural-language slash pairs in prose without treating them as repo slugs', () => {
    const split = splitNomenclature('Support read/write access and/or offline fallback.');
    expect(split.tokens.some((t) => t.startsWith('repo:'))).toBe(false);
    expect(split.prose).toContain('read/write');
    expect(split.prose).toContain('and/or');
  });

  it('strips fenced code blocks from prose while retaining their identifiers symbolically', () => {
    const split = splitNomenclature(
      'Check the helper below:\n```ts\nconst x = joinValidated(leftGraph, rightGraph);\n```\nIt validates acyclicity.',
    );
    expect(split.tokens).toContain('sym:joinValidated');
    expect(split.tokens).toContain('sym:leftGraph');
    expect(split.prose).not.toContain('joinValidated');
    expect(split.prose).toContain('validates acyclicity');
  });

  it('classifies backticked paths, protocol tags, and repo slugs identically to plain text', () => {
    const plain = splitNomenclature('Update src/ledger/git1.ts for git/1 in wetwarehq/disco-.');
    const backticked = splitNomenclature('Update `src/ledger/git1.ts` for `git/1` in `wetwarehq/disco-`.');
    expect(backticked.tokens).toEqual(plain.tokens);
    expect(nomenclatureOverlap(plain.tokens, backticked.tokens).score).toBe(1);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { RESEARCH_PROMPT } from '../src/tools/research-prompt.js';
import { parseAtom, research, researchTerms } from '../src/tools/research.js';

function entry(id: string, date: string, title: string, summary: string): string {
  return `<entry><id>https://arxiv.org/abs/${id}</id><title>${title}</title><published>${date}T00:00:00Z</published><summary>${summary}</summary></entry>`;
}

function atom(...entries: string[]): string {
  return `<feed>${entries.join('')}</feed>`;
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
}

describe('researchTerms', () => {
  it('deduplicates subject words of at least three letters and caps the result at six', () => {
    expect(researchTerms('AI graph neural GRAPH, network-based frontier frontier analysis models')).toEqual([
      'graph',
      'neural',
      'network',
      'based',
      'frontier',
      'analysis',
    ]);
    expect(researchTerms('AI ML')).toEqual([]);
  });
});

describe('parseAtom', () => {
  it('decodes Atom fields, strips arXiv versions, caps summaries, and keeps the 12 newest papers', () => {
    const entries = Array.from({ length: 13 }, (_, index) => {
      const day = String(index + 1).padStart(2, '0');
      const id = `2401.${String(index + 1).padStart(5, '0')}v2`;
      const summary = index === 12 ? 'Recent &amp; important.' : 'x'.repeat(1300);
      return entry(id, `2024-01-${day}`, `Paper ${index + 1}`, summary);
    });

    const papers = parseAtom(atom(...entries));

    expect(papers).toHaveLength(12);
    expect(papers[0]).toMatchObject({
      id: '2401.00013',
      title: 'Paper 13',
      published: '2024-01-13',
      summary: 'Recent & important.',
    });
    expect(papers.some((paper) => paper.id === '2401.00001')).toBe(false);
    expect(papers[1]!.summary).toHaveLength(1200);
  });
});

describe('research', () => {
  it('retries arXiv with OR after an empty AND result and sends the exact prompt and web plugin', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    let arxivCalls = 0;
    let chatBody: Record<string, unknown> | undefined;
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.startsWith('https://export.arxiv.org/')) {
        arxivCalls++;
        return new Response(arxivCalls === 1 ? atom() : atom(entry('2401.12345v3', '2024-01-02', 'A finding', 'An abstract.')));
      }
      chatBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({ choices: [{ message: { content: '### research::quantum-error-correction (2026-12-26)' } }] });
    }) as typeof fetch;

    const result = await research('Quantum error correction', {
      apiKey: 'openrouter-secret',
      model: 'openrouter/planning-model',
      fetchFn,
      now: () => new Date('2026-12-26T12:00:00.000Z'),
    });

    const searches = calls.filter((call) => call.url.startsWith('https://export.arxiv.org/'));
    expect(searches).toHaveLength(2);
    expect(searches.map((call) => new URL(call.url).searchParams.get('search_query'))).toEqual([
      'all:Quantum+AND+error+AND+correction',
      'all:Quantum+OR+error+OR+correction',
    ]);
    expect(searches.every((call) => call.init?.method === 'GET' && call.init.redirect === 'follow')).toBe(true);
    expect(new URL(searches[0]!.url).searchParams.get('sortBy')).toBe('relevance');
    expect(new URL(searches[0]!.url).searchParams.get('max_results')).toBe('25');
    expect(chatBody).toMatchObject({
      model: 'openrouter/planning-model',
      messages: [
        { role: 'system', content: RESEARCH_PROMPT },
        {
          role: 'user',
          content:
            'SUBJECT: Quantum error correction\nDATE: 2026-12-26\n\nSOURCES:\n[arXiv 2401.12345] A finding (2024-01-02)\nAn abstract.',
        },
      ],
      plugins: [{ id: 'web', max_results: 8 }],
    });
    expect(Buffer.byteLength(RESEARCH_PROMPT)).toBe(1363);
    expect(calls.filter((call) => call.url.includes('openrouter.ai'))).toHaveLength(1);
    expect(result).toBe('### research::quantum-error-correction (2026-12-26)');
  });
});
